// v1.4-d: the WooCommerce card loads its stores and shows the cash on delivery block only while the server offers it.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ cells: [] as unknown[], next: 0, ran: new Set<string>() }));
// State is kept between static renders and each effect runs once, so the card's own load fills it.
vi.mock('react', async (original) => {
  const actual = await original<typeof import('react')>();
  const useState = (initial: unknown) => {
    const i = h.next++;
    if (!(i in h.cells)) h.cells[i] = typeof initial === 'function' ? initial() : initial;
    return [h.cells[i], (value: unknown) => { h.cells[i] = typeof value === 'function' ? value(h.cells[i]) : value; }];
  };
  const useEffect = (run: () => void) => {
    if (h.ran.has(run.toString())) return;
    h.ran.add(run.toString());
    run();
  };
  return { ...actual, default: { ...actual, useEffect, useState }, useEffect, useState };
});
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/components/auth/require-role', () => ({ RequireRole: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));
vi.mock('./commerce-rules-editor', () => ({ CommerceRulesEditor: () => null }));
vi.mock('./commerce-followups-editor', () => ({ CommerceFollowupsEditor: () => null }));

import { authFetch } from '@/lib/auth/client';
import { WooCommerceCard } from './woocommerce-card';

const store = { id: 's-1', store_url: 'https://shop.example.com', consent_meta_key: null, connected_at: '', delivery_url: 'https://x.example/w',
  cod_confirm_enabled: true, cod_declined_status: null, cod_confirm_on_hold: false };
const messages = JSON.parse(readFileSync('messages/en.json', 'utf8'));
const render = () => {
  h.next = 0;
  return renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages} timeZone="Asia/Kolkata"><WooCommerceCard /></NextIntlClientProvider>);
};
async function loaded(payload: object) {
  vi.mocked(authFetch).mockResolvedValue(Response.json({ stores: [store], cart_enabled: false, ...payload }));
  render();
  await vi.waitFor(() => expect(render()).toContain(store.store_url));
  return render();
}
const TITLE = messages.Integrations.woocommerce.codConfirm.title as string;

describe('the WooCommerce card', () => {
  beforeEach(() => { h.cells = []; h.ran.clear(); });

  it('shows no cash on delivery block when the server does not offer it', async () => {
    expect(await loaded({})).not.toContain(TITLE);
  });

  it('shows it in the store row, with the template of the workspace, when offered', async () => {
    const html = await loaded({ cod_confirm_available: true, cod_template: { name: 'woo_cod', yes_label: 'Confirm', no_label: 'Cancel order', ready: true } });
    expect(html).toContain(TITLE);
    expect(html).toContain('&quot;Cancel order&quot; cancels.');
  });
});
