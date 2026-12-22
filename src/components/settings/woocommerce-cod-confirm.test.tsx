// v1.4-d: the cash on delivery settings of one WooCommerce store, and the store's answer in an order's history.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { OrderTimelinePanel } from '@/components/commerce/orders/order-timeline';
import type { OrderTimeline } from '@/components/commerce/orders/order-api';
import { authFetch } from '@/lib/auth/client';
import { codOf, saveCod, WooCodConfirm, type CodTemplate } from './woocommerce-cod-confirm';

const wrap = (node: React.ReactNode, locale = 'en') => (
  <NextIntlClientProvider locale={locale} messages={JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8'))} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>);
const store = { id: 's-1', store_url: 'https://shop.example.com', consent_meta_key: null, connected_at: '', delivery_url: 'https://x.example/w',
  cod_confirm_enabled: true, cod_declined_status: 'on-hold' as const, cod_confirm_on_hold: true };
const ready: CodTemplate = { name: 'woo_cod', yes_label: 'Confirm', no_label: 'Cancel order', ready: true };
const html = (template: CodTemplate | null, locale = 'en') => renderToStaticMarkup(wrap(<WooCodConfirm store={store} template={template} onSaved={() => {}} />, locale));

describe('cash on delivery confirmation on the WooCommerce card', () => {
  it('names the two buttons, or asks for a template that has them', () => {
    expect(html(ready)).toContain('&quot;Confirm&quot; confirms, &quot;Cancel order&quot; cancels.');
    for (const missing of [null, { ...ready, ready: false }]) {
      expect(html(missing)).toContain('exactly two reply buttons');
      expect(html(missing)).toContain('href="/commerce/settings?section=notifications"');
    }
  });

  it('offers orders on hold as a second switch (left-c)', () => {
    expect(html(ready)).toContain('Also ask when the shop puts the order on hold');
  });

  it.each(['es', 'ko', 'pt', 'hi'])('has every text in %s', (locale) => {
    expect(html(ready, locale) + html(null, locale)).not.toContain('Integrations.');
  });

  it('is on the card only when the server offers it', () => {
    expect(codOf({})).toBeNull();
    expect(codOf({ cod_confirm_available: false, cod_template: ready })).toBeNull();
    expect(codOf({ cod_confirm_available: true })).toEqual({ template: null });
    expect(codOf({ cod_confirm_available: true, cod_template: ready })).toEqual({ template: ready });
  });

  it('saves one setting with the other kept, and reports a refusal', async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(Response.json({ store: { ...store, cod_confirm_enabled: false } }));
    expect(await saveCod(store, { enabled: false })).toMatchObject({ cod_confirm_enabled: false });
    const [url, init] = vi.mocked(authFetch).mock.calls[0];
    expect([url, init!.method]).toEqual(['/api/integrations/woocommerce', 'PATCH']);
    expect(JSON.parse(init!.body as string)).toEqual({ id: 's-1', cod: { enabled: false, declinedStatus: 'on-hold', onHold: true } });
    vi.mocked(authFetch).mockResolvedValueOnce(Response.json({ store }));
    await saveCod(store, { declinedStatus: null });
    expect(JSON.parse(vi.mocked(authFetch).mock.calls[1][1]!.body as string).cod).toEqual({ enabled: true, declinedStatus: null, onHold: true });
    vi.mocked(authFetch).mockResolvedValueOnce(Response.json({ code: 'cod_invalid' }, { status: 400 }));
    expect(await saveCod(store, {})).toBeNull();
  });

  it('tells in the order history whether the store has the answer, and why not', () => {
    const event = (id: string, kind: string, detail: string | null) => ({ id, kind, detail, from_status: null, to_status: null, actor: 'system', actor_name: null, created_at: '2026-12-17T10:00:00Z' });
    const timeline = { documents: [], messages: [], events: [event('1', 'store_answer_saved', null), event('2', 'store_answer_failed', 'plugin_missing'), event('3', 'store_answer_saved', 'status_kept')] } as unknown as OrderTimeline;
    const text = renderToStaticMarkup(wrap(<OrderTimelinePanel timeline={timeline} />));
    expect(text).toContain('Answer saved in WooCommerce<');
    expect(text).toContain('Answer saved in WooCommerce · the order was changed in the shop after the answer');
    expect(text).toContain('Update the order there. · the plugin is missing or too old');
  });
});
