// Settings › Website chat › a widget › Display rules (v1.2-w7), rendered statically like webchat-section.test.tsx;
// what the form sends and what the page tester answers are plain functions.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import en from '../../../../messages/en.json';
import { DEFAULT_DISPLAY_RULES, parseDisplayRules, type DisplayRules } from '@/lib/webchat/display-rules';
import type { WebWidgetDetail } from '@/lib/webchat/widgets';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: null }) }));
vi.mock('@/lib/data/client', () => ({ createClient: vi.fn() }));

import { widgetOptions } from '../inbox/routing-rules-card';
import { draftOf, invalidPatterns, rulesOf, RulesTab, testPage } from './rules-tab';
import { saveDisplayRules } from './webchat-actions';

const t = en.Webchat.settings.rules;
const RULES: DisplayRules = { pages: { mode: 'except', patterns: ['/cart', '/blog/*'] }, devices: 'desktop', position: { side: 'left', offset_x: 12, offset_y: 64 },
  launcher: 'hide', auto_open: { after_seconds: 30, scroll_percent: null }, teaser: { enabled: true, text: 'Need help?', after_seconds: 7 }, schedule: 'working_hours' };
const widget = (display_rules: unknown = {}): WebWidgetDetail => ({
  id: '33333333-3333-4333-8333-333333333333', name: 'Main site', public_key: 'wk_abcdefghijklmnopqrstuvwx', enabled: true, allowed_domains: ['example.com'],
  created_at: '2026-12-15T00:00:00.000Z', updated_at: '2026-12-15T00:00:00.000Z', settings: {}, appearance: {}, display_rules: display_rules as Record<string, unknown>, prechat_form: {},
});
const tab = (rules: unknown = {}, canEdit = true) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en}>
    <RulesTab widget={widget(rules)} canEdit={canEdit} onSaved={() => {}} onDeleted={() => {}} embedOrigin="https://app.example.com" />
  </NextIntlClientProvider>);

describe('RulesTab', () => {
  it('shows the stored rules', () => {
    const html = tab(RULES);
    expect(html).toContain('/cart\n/blog/*</textarea>');
    for (const [id, value] of [['webchat-rules-x', '12'], ['webchat-rules-y', '64'], ['webchat-rules-seconds', '30'], ['webchat-rules-teaser', 'Need help?'], ['webchat-rules-teaser-seconds', '7']])
      expect(html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`))?.[0], id).toContain(`value="${value}"`);
    expect(html).toContain(t.teaserNeedsLauncher);
    expect(html).not.toContain('webchat-rules-problem');
  });

  it('starts from today\'s widget, with the own-button code and nothing to save', () => {
    const html = tab();
    expect(html).not.toContain('webchat-rules-patterns');
    expect(html).toContain('&lt;button data-bodhinox-chat&gt;Chat with us&lt;/button&gt;');
    expect(html.match(/<button[^>]*data-testid="webchat-rules-save"[^>]*>/)?.[0]).toMatch(/\sdisabled=/);
  });

  it('is read-only for a non-admin', () => {
    const html = tab(RULES, false);
    expect(html).not.toContain('webchat-rules-save');
    expect(html.match(/<textarea[^>]*>/)?.[0]).toMatch(/\sdisabled=/);
  });
});

describe('the form', () => {
  it('sends exactly the rules it shows', async () => {
    for (const rules of [RULES, DEFAULT_DISPLAY_RULES]) expect(rulesOf(draftOf(parseDisplayRules(rules)))).toEqual(rules);
    const send = vi.fn(async () => new Response(JSON.stringify({ widget: widget(RULES) }), { status: 200 }));
    expect((await saveDisplayRules(send, 'w1', RULES)).ok).toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith('/api/webchat/widgets/w1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ display_rules: RULES }) }));
  });

  it('cannot be saved with a line that is not a page or a number out of range; blank means off', () => {
    const draft = draftOf(RULES);
    expect(invalidPatterns('/ok\n\n pricing \nhttps://a.com/x')).toEqual(['pricing']);
    expect(rulesOf({ ...draft, patterns: '/ok\npricing' })).toBeNull();
    for (const bad of [{ x: '' }, { x: '201' }, { y: '-1' }, { autoSeconds: '0' }, { autoScroll: '1e1' }, { teaserSeconds: '' }]) expect(rulesOf({ ...draft, ...bad }), JSON.stringify(bad)).toBeNull();
    expect(rulesOf({ ...draft, autoSeconds: ' ', autoScroll: '50' })?.auto_open).toEqual({ after_seconds: null, scroll_percent: 50 });
  });

  it('tests a page address with the loader\'s own matcher', () => {
    const pages = { mode: 'except' as const, patterns: ['/cart', '/café/*'] };
    for (const address of ['/cart', '/cart/?a=1', 'https://shop.example.com/cart#x', 'shop.example.com/cart', '/café/menu']) expect(testPage(pages, address), address).toBe(false);
    for (const address of ['/', 'https://shop.example.com', '/cart/2']) expect(testPage(pages, address), address).toBe(true);
    expect(testPage({ ...pages, mode: 'only' }, '/cart')).toBe(true);
    for (const address of ['', 'a b', 'https://']) expect(testPage(pages, address), address).toBeNull();
  });
});

it('a routing rule offers the widgets, and keeps a deleted one it already has', () => {
  const labels = { any: 'Any', deleted: 'Gone' };
  const list = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
  expect(widgetOptions(list, 'a', labels).map((o) => o.label)).toEqual(['Any', 'A', 'B']);
  expect(widgetOptions(list, 'z', labels).at(-1)).toEqual({ value: 'z', label: 'Gone' });
});
