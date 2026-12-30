import { afterEach, describe, expect, it, vi } from 'vitest';
import { activeTab, breadcrumbFor, buildSections, featureForPath, MAX_TABS, pageLockForPath, sectionFor, sidebarGroups } from './sections';

const both = buildSections(['whatsapp', 'instagram']);
const section = (path: string) => sectionFor(path, both)?.id ?? null;
const tab = (path: string) => { const s = sectionFor(path, both); return s ? activeTab(path, s)?.href ?? null : null; };
const crumbs = (path: string, sections = both) => breadcrumbFor(path, sections);

afterEach(() => vi.unstubAllEnvs());

describe('sections', () => {
  it('lists Call history under Contacts only while calling is on, and Contacts draws its own tab list', () => {
    const contacts = () => buildSections(['whatsapp', 'instagram']).find((s) => s.id === 'contacts')!;
    expect(contacts()).toMatchObject({ framed: true, railTabs: true });
    expect(contacts().tabs.map((t) => t.href)).not.toContain('/contacts/calls');
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', 'true');
    expect(contacts().tabs.at(-1)).toEqual({ href: '/contacts/calls', labelKey: 'callHistory', more: true });
  });

  it('has Home first and Settings last, in sidebar order', () => {
    expect(both.map((s) => s.id)).toEqual(
      ['home', 'inbox', 'contacts', 'automation', 'campaigns', 'ads', 'ai', 'sales', 'orders', 'products', 'store', 'analytics', 'settings']);
    expect(both[0]).toMatchObject({ id: 'home', href: '/dashboard', tabs: [] });
  });

  it(`never gives a section more than ${MAX_TABS} tabs, whichever channels are on`, () => {
    for (const enabled of [['whatsapp'], ['instagram'], ['whatsapp', 'instagram']] as const)
      for (const s of buildSections([...enabled])) expect(s.tabs.length, `${enabled}: ${s.id}`).toBeLessThanOrEqual(MAX_TABS);
  });

  it('splits selling into Leads, Orders, Products and Online store, and puts every report in Analytics', () => {
    const tabs = (id: string) => both.find((s) => s.id === id)!.tabs.map((t) => [t.href, t.labelKey]);
    expect(both.find((s) => s.id === 'sales')!.labelKey).toBe('leads');
    expect(tabs('sales')).toEqual([['/pipelines', 'pipelines'], ['/appointments', 'appointments']]);
    expect(tabs('orders')).toEqual([['/commerce/orders', 'orders'], ['/commerce/orders/customers', 'shopCustomers'], ['/commerce/orders/abandoned', 'abandonedCarts'], ['/commerce/payments', 'payments']]);
    expect(tabs('products')).toEqual([['/commerce/catalogue', 'allProducts'], ['/commerce/products', 'whatsappSync']]);
    expect(both.find((s) => s.id === 'store')!.labelKey).toBe('onlineStore');
    expect(tabs('store')).toEqual([['/commerce/store', 'store'], ['/commerce/store/discounts', 'discounts'], ['/commerce/store/posts', 'shopBlog'], ['/commerce/reviews', 'reviews'], ['/commerce/store/files', 'shopFiles'], ['/commerce/settings', 'storeSettings']]);
    expect(both.find((s) => s.id === 'analytics')!.href).toBe('/analytics');
    expect(tabs('analytics').map(([, key]) => key)).toEqual(['analyticsOverview', 'analyticsCustom', 'analyticsConversations', 'store', 'campaignResults', 'analyticsTeam', 'reports']);
  });

  it('lists Sales under Analytics only while its switch is on (backlog 319)', () => {
    const tabs = (sales?: boolean) => buildSections(['whatsapp'], { sales }).find((s) => s.id === 'analytics')!.tabs;
    expect(tabs(false)).toEqual(tabs());
    expect(tabs().map((t) => t.href)).not.toContain('/analytics/sales');
    expect(tabs(true)).toContainEqual({ href: '/analytics/sales', labelKey: 'sales', more: true });
    expect(tabs(true).length).toBeLessThanOrEqual(MAX_TABS);
    // The page shows the plan notice itself: a rule here would answer for it while the switch is off.
    expect(featureForPath('/analytics/sales')).toBeNull();
  });

  it('lists Spend under Analytics only for those who may see it (backlog 321)', () => {
    const tabs = (spend?: boolean) => buildSections(['whatsapp'], { spend }).find((s) => s.id === 'analytics')!.tabs;
    expect(tabs(false)).toEqual(tabs());
    expect(tabs().map((t) => t.href)).not.toContain('/analytics/spend');
    expect(tabs(true)).toContainEqual({ href: '/analytics/spend', labelKey: 'analyticsSpend', more: true });
    expect(tabs(true).length).toBeLessThanOrEqual(MAX_TABS);
    expect(featureForPath('/analytics/spend')).toBeNull();
  });

  it('shows at most four tabs in a row, the rest under More', () => {
    for (const s of both) expect(s.tabs.filter((t) => !t.more).length, s.id).toBeLessThanOrEqual(4);
  });

  it('leaves Campaigns out without WhatsApp, and gives Automation the same tabs on any channels', () => {
    expect(buildSections(['instagram']).map((s) => s.id)).not.toContain('campaigns');
    const waOnly = buildSections(['whatsapp']);
    // Automations, Always-on replies, Keywords; Sequences and Rules under More.
    const five = ['automations', 'alwaysOn', 'keywords', 'sequences', 'rules'];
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
      ['groupGrow', ['campaigns', 'ads', 'automation', 'ai']],
      ['groupSell', ['sales', 'orders', 'products', 'store']],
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
    expect(section('/ads')).toBe('ads');
    expect(section('/commerce/orders')).toBe('orders');
    expect(section('/commerce/orders/counter')).toBe('orders');
    expect(section('/commerce/payments')).toBe('orders');
    expect(section('/commerce/insights')).toBe('analytics');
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
    expect(section('/contacts/calls')).toBe('contacts');
    expect(tab('/contacts/123')).toBe('/contacts');
    expect(tab('/contacts/segments')).toBe('/contacts/segments');
    expect(tab('/contacts/fields')).toBe('/contacts/fields');
    expect(tab('/contacts/lists')).toBe('/contacts/lists');
    expect(tab('/contacts/tags')).toBe('/contacts/tags');
    expect(tab('/analytics')).toBe('/analytics');
    expect(tab('/analytics/campaigns')).toBe('/analytics/campaigns');
    expect(tab('/analytics/custom')).toBe('/analytics/custom');
    expect(tab('/commerce/orders/counter')).toBe('/commerce/orders');
    expect(tab('/dashboard')).toBeNull();
  });
});

describe('breadcrumb', () => {
  it('shows Section › Tab, the tab a link when the page is a record under it', () => {
    expect(crumbs('/commerce/orders/abc')).toEqual([
      // Section and tab share a name, so the trail says it once.
      { labelKey: 'orders', href: '/commerce/orders' },
    ]);
    expect(crumbs('/commerce/reviews')).toEqual([{ labelKey: 'onlineStore', href: '/commerce/store' }, { labelKey: 'reviews' }]);
    expect(crumbs('/analytics')).toEqual([{ labelKey: 'analytics', href: '/analytics' }, { labelKey: 'analyticsOverview' }]);
    expect(crumbs('/broadcasts')).toEqual([{ labelKey: 'campaigns', href: '/broadcasts' }, { labelKey: 'allCampaigns' }]);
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

  it('names the Automation tab in the trail, and keeps Instagram tools under Automations', () => {
    expect(crumbs('/automation')).toEqual([{ labelKey: 'automation', href: '/automation' }, { labelKey: 'automations' }]);
    expect(crumbs('/automation/basic')).toEqual([{ labelKey: 'automation', href: '/automation' }, { labelKey: 'alwaysOn' }]);
    expect(crumbs('/whatsapp/flows/abc')).toEqual([{ labelKey: 'automation', href: '/automation' }, { labelKey: 'automations', href: '/automation' }]);
    expect(crumbs('/instagram/home')).toEqual([{ labelKey: 'automation', href: '/automation' }, { labelKey: 'automations', href: '/automation' }]);
    expect(crumbs('/instagram/comments')).toEqual([
      { labelKey: 'automation', href: '/automation' },
      { labelKey: 'automations', href: '/automation' },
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
    for (const path of ['/analytics', '/analytics/custom', '/analytics/conversations', '/dashboard', '/templates', '/adsx', '/settings'])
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
  it('sits once, under Leads, only while the switch is on', () => {
    const tasks = (opts?: { tasks?: boolean }) => buildSections(['whatsapp'], opts).flatMap((s) => s.tabs.filter((tab) => tab.href === '/tasks').map(() => s.id));
    expect(tasks()).toEqual([]);
    expect(tasks({ tasks: true })).toEqual(['sales']);
    expect(breadcrumbFor('/tasks', buildSections(['whatsapp'], { tasks: true })).map((c) => c.labelKey)).toEqual(['leads', 'tasks']);
  });
});

describe('Tickets tab (v2.2-e)', () => {
  it('is in Leads after Tasks only while the switch is on, within the tab limit', () => {
    const sales = (opts?: { tasks?: boolean; tickets?: boolean }) => buildSections(['whatsapp'], opts).find((s) => s.id === 'sales')!.tabs.map((tab) => tab.href);
    expect(sales({ tickets: false })).toEqual(sales());
    expect(sales({ tickets: true })).toEqual([...sales(), '/tickets']);
    expect(sales({ tasks: true, tickets: true })).toEqual([...sales(), '/tasks', '/tickets']);
    // The row shows four tabs.
    expect(sales({ tasks: true, tickets: true }).length).toBeLessThanOrEqual(4);
    expect(breadcrumbFor('/tickets', buildSections(['whatsapp'], { tickets: true })).map((c) => c.labelKey)).toEqual(['leads', 'tickets']);
  });
});
