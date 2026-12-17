// v1.4-g: the "Remove Bodhinox branding" card. Rendered statically, with the Switch replaced by a recorder so its handler can be called.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface SwitchProps { checked: boolean; disabled: boolean; onCheckedChange: (on: boolean) => void }
const h = vi.hoisted(() => ({ last: null as unknown, send: vi.fn(), error: vi.fn(), success: vi.fn() }));
vi.mock('@/components/ui/switch', () => ({ Switch: (props: unknown) => { h.last = props; return null; } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.send }));
vi.mock('sonner', () => ({ toast: { error: h.error, success: h.success } }));

import { ShopBrandingCard } from './shop-branding-card';

const messages = (locale: string) => JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8'));
const texts = messages('en').Commerce.storeSite.branding;
const onSaved = vi.fn();
const draw = (over: Partial<React.ComponentProps<typeof ShopBrandingCard>> = {}, locale = 'en') => {
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={messages(locale)}>
      <ShopBrandingCard branding={{ hidden: false, allowed: true }} shopSaved canEdit onSaved={onSaved} {...over} />
    </NextIntlClientProvider>);
  return { html, toggle: h.last as SwitchProps };
};
const answer = (status: number, body: unknown) => h.send.mockResolvedValue(new Response(JSON.stringify(body), { status }));

beforeEach(() => vi.clearAllMocks());

describe('ShopBrandingCard', () => {
  it('lets an admin with the plan feature switch it', () => {
    const { html, toggle } = draw();
    expect(toggle).toMatchObject({ checked: false, disabled: false });
    expect(html).not.toContain(texts.needsPlan);
    expect(html).not.toContain(texts.needsShop);
  });

  it('is read-only for agents and before the shop address is saved', () => {
    expect(draw({ canEdit: false }).toggle.disabled).toBe(true);
    const unsaved = draw({ shopSaved: false });
    expect(unsaved.toggle.disabled).toBe(true);
    expect(unsaved.html).toContain(texts.needsShop);
  });

  it('cannot be switched on without the plan feature, but can be switched off after the plan lost it', () => {
    const off = draw({ branding: { hidden: false, allowed: false } });
    expect(off.toggle.disabled).toBe(true);
    expect(off.html).toContain(texts.needsPlan);
    expect(draw({ branding: { hidden: true, allowed: false } }).toggle).toMatchObject({ checked: true, disabled: false });
  });

  it('hands a saved choice to the panel', async () => {
    answer(200, { branding: { hidden: true, allowed: true } });
    draw().toggle.onCheckedChange(true);
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledWith({ hidden: true, allowed: true }));
    expect(h.send).toHaveBeenCalledWith('/api/commerce/store-site/branding', expect.objectContaining({ method: 'PUT', body: '{"hideBranding":true}' }));
    expect(h.success).toHaveBeenCalledWith(texts.saved);
  });

  it('keeps the old choice and says why when it is refused', async () => {
    answer(402, { error: 'plan' });
    draw().toggle.onCheckedChange(true);
    await vi.waitFor(() => expect(h.error).toHaveBeenCalledWith(texts.needsPlan));
    h.send.mockRejectedValue(new Error('offline'));
    draw().toggle.onCheckedChange(true);
    await vi.waitFor(() => expect(h.error).toHaveBeenCalledTimes(2));
    expect(onSaved).not.toHaveBeenCalled();
  });

  it.each(['en', 'es', 'ko', 'pt', 'hi'])('has every text (%s)', (locale) => {
    const { html } = draw({ shopSaved: false, branding: { hidden: false, allowed: false } }, locale);
    const own = messages(locale).Commerce.storeSite.branding;
    expect(Object.keys(own)).toEqual(Object.keys(texts));
    for (const key of ['title', 'hint', 'label', 'iconHint', 'addressNote', 'needsPlan', 'needsShop']) expect(html).toContain(own[key]);
    expect(messages(locale).Settings.plan.features.shop_unbranded).toBeTruthy();
  });
});
