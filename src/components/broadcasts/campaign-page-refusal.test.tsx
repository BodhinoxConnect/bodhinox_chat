// What the campaign page itself says when the server refuses its Resume or "Retry failed" (the list: resume-refusal.test.tsx).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  cells: [] as unknown[], next: 0, effects: [] as (() => unknown)[], error: vi.fn(), code: 'cost_cap', goOn: null as null | ((goOn: boolean) => unknown),
}));
// Static rendering keeps no state and runs no effects, so both are kept here between two renders.
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const useState = (initial: unknown) => {
    const i = h.next++;
    if (!(i in h.cells)) h.cells[i] = typeof initial === 'function' ? initial() : initial;
    return [h.cells[i], (value: unknown) => { h.cells[i] = typeof value === 'function' ? value(h.cells[i]) : value; }];
  };
  const useEffect = (run: () => unknown) => { h.effects.push(run); };
  return { ...actual, default: { ...actual, useEffect, useState }, useEffect, useState };
});
vi.mock('sonner', () => ({ toast: { error: h.error, success: vi.fn() } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useParams: () => ({ id: 'b' }) }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));
vi.mock('@/components/ui/confirm-dialog', async (original) => ({ ...(await original<object>()), useConfirm: () => async () => true }));
vi.mock('@/lib/auth/client', () => ({
  authFetch: async (_url: string, init?: { method?: string }) => (init?.method === 'POST'
    ? Response.json({ error: 'server text', code: h.code, hit: 'month' }, { status: 409 }) : Response.json({}, { status: 404 })),
}));
vi.mock('@/lib/data/client', () => {
  const campaign = { id: 'b', name: 'Launch', status: 'sending', kind: 'broadcast', channel: 'whatsapp', template_name: 'promo', template_language: 'en',
    created_at: '2027-01-01T00:00:00Z', total_recipients: 1, sent_count: 0, delivered_count: 0, read_count: 0, replied_count: 0, failed_count: 0 };
  const from = (table: string) => {
    const answer = { data: table === 'broadcasts' ? campaign : [], count: 0, error: null };
    const chain: Record<string, unknown> = { then: (done: (r: unknown) => unknown) => Promise.resolve(answer).then(done) };
    for (const m of ['select', 'eq', 'order', 'is', 'in', 'limit', 'single', 'maybeSingle']) chain[m] = () => chain;
    return chain;
  };
  return { createClient: () => ({ from }) };
});
vi.mock('./campaign-numbers-card', () => ({ CampaignNumbersCard: ({ onMoved }: { onMoved: (goOn: boolean) => unknown }) => { h.goOn = onMoved; return null; } }));

import Page from '@/app/(dashboard)/broadcasts/[id]/page';

it('says it in the language of the member, and keeps the server text for a code without one', async () => {
  const messages = (await import('../../../messages/hi.json')).default;
  const render = () => {
    h.next = 0; h.effects = [];
    renderToStaticMarkup(<NextIntlClientProvider locale="hi" timeZone="UTC" messages={messages}><Page /></NextIntlClientProvider>);
  };
  render();
  for (const run of h.effects) try { run(); } catch { /* an effect that needs a browser */ }
  await vi.waitFor(() => { render(); expect(h.goOn).not.toBeNull(); });
  await h.goOn!(true);
  expect(h.error.mock.lastCall![0]).toContain(messages.Campaigns.actions.errors.cost_cap);
  h.code = 'template_unavailable';
  await h.goOn!(true);
  expect(h.error.mock.lastCall![0]).toContain('server text');
});
