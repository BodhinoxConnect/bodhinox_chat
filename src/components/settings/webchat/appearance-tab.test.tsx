// Settings › Website chat › a widget › Appearance (v1.2-w6), rendered statically like webchat-section.test.tsx.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import en from '../../../../messages/en.json';
import { DEFAULT_APPEARANCE } from '@/lib/webchat/appearance';
import type { WebWidgetDetail } from '@/lib/webchat/widgets';

vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: '11111111-1111-4111-8111-111111111111' }) }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { AppearanceTab, lowContrast } from './appearance-tab';
import { saveAppearance } from './webchat-actions';

const KEY = 'wk_abcdefghijklmnopqrstuvwx';
const IMAGE = '99999999-9999-4999-8999-999999999999';
const t = en.Webchat.settings.appearance;
const widget = (appearance: Record<string, unknown> = {}): WebWidgetDetail => ({
  id: '33333333-3333-4333-8333-333333333333', name: 'Main site', public_key: KEY, enabled: true, allowed_domains: ['example.com'],
  created_at: '2026-12-15T00:00:00.000Z', updated_at: '2026-12-15T00:00:00.000Z', settings: {}, appearance, display_rules: {}, prechat_form: {},
});
const tab = (appearance: Record<string, unknown> = {}, props: { canEdit?: boolean; canUnbrand?: boolean } = {}) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en}><ConfirmProvider>
    <AppearanceTab widget={widget(appearance)} canEdit onSaved={() => {}} onDeleted={() => {}} embedOrigin="https://app.example.com" {...props} />
  </ConfirmProvider></NextIntlClientProvider>);
const tag = (html: string, id: string) => html.match(new RegExp(`<[^>]*data-testid="${id}"[^>]*>`))?.[0] ?? '';
const isOff = (markup: string) => /\sdisabled=|\sdata-disabled|aria-disabled="true"/.test(markup);

describe('AppearanceTab', () => {
  it('shows the saved look in the fields and the live preview', () => {
    const html = tab({ ...DEFAULT_APPEARANCE, color: '#0071e3', avatar: IMAGE, greeting: true, texts: { en: { title: 'Asha Shop', greeting: 'Namaste!' } } });
    expect(html).toContain('value="#0071e3"');
    expect(html).toContain('Asha Shop</h1>');
    expect(html).toContain('--primary:#0071e3');
    expect(html.match(/Namaste!/g)).toHaveLength(2);
    expect(html).toContain(`src="/api/public/webchat/${KEY}/asset/${IMAGE}"`);
    expect(tag(html, 'webchat-appearance-preview')).toContain('inert');
  });

  it('keeps the branding switch off and disabled, with the line in the preview, unless the plan allows it', () => {
    const locked = tab({ hide_branding: true });
    expect(isOff(tag(locked, 'webchat-appearance-branding'))).toBe(true);
    expect(tag(locked, 'webchat-appearance-branding')).toContain('aria-checked="false"');
    expect(locked).toContain(t.hideBrandingPlan);
    expect(locked).toContain('data-testid="webchat-powered-by"');
    const allowed = tab({ hide_branding: true }, { canUnbrand: true });
    expect(isOff(tag(allowed, 'webchat-appearance-branding'))).toBe(false);
    expect(allowed).not.toContain(t.hideBrandingPlan);
    expect(allowed).not.toContain('data-testid="webchat-powered-by"');
  });

  it('is read-only for a non-admin', () => {
    const html = tab({}, { canEdit: false, canUnbrand: true });
    expect(html).not.toContain('webchat-appearance-save');
    for (const id of ['webchat-appearance-launcher_image', 'webchat-appearance-avatar', 'webchat-appearance-greeting', 'webchat-appearance-branding'])
      expect(isOff(tag(html, id)), id).toBe(true);
    expect(html.match(/<textarea[^>]*id="webchat-appearance-away"[^>]*>/)?.[0]).toMatch(/\sdisabled/);
  });

  it('warns about a colour that is hard to see, without blocking it', () => {
    expect(tab({ color: '#ffee99' })).toContain('data-testid="webchat-appearance-contrast"');
    expect(tab({ color: '#0071e3' })).not.toContain('data-testid="webchat-appearance-contrast"');
    expect(lowContrast('#111111', 'light')).toBe(false);
    expect(lowContrast('#111111', 'auto')).toBe(true);
    expect(lowContrast(null, 'auto')).toBe(false);
  });

  it('saves the whole appearance in one PATCH and maps a refused picture', async () => {
    const send = vi.fn(async () => new Response(JSON.stringify({ widget: widget() }), { status: 200 }));
    expect((await saveAppearance(send, 'w1', DEFAULT_APPEARANCE)).ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('/api/webchat/widgets/w1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ appearance: DEFAULT_APPEARANCE }) }));
    expect(await saveAppearance(async () => new Response('{"error":"invalid_image"}', { status: 400 }), 'w1', DEFAULT_APPEARANCE)).toEqual({ ok: false, key: 'invalid_image' });
  });
});
