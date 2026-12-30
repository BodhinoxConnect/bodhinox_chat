// The number a campaign goes out from reaches the server from the audience step and from "Send as new arrivals". No DOM in the
// unit suite: rendered to text with state kept by call order and effects run in between, as in list-pickers.test.tsx.
import React from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import en from '../../../messages/en.json';

const h = vi.hoisted(() => ({
  cells: [] as unknown[], next: 0, effects: [] as (() => unknown)[], loading: false, numbers: [] as unknown[],
  pick: {} as Record<string, (value: string) => void>, press: null as null | (() => void),
  sent: [] as { url: string; body: Record<string, unknown> }[], answer: { status: 200, body: {} as unknown },
}));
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
vi.mock('@/components/settings/numbers/use-whatsapp-numbers', async (original) => ({
  ...(await original<typeof import('@/components/settings/numbers/use-whatsapp-numbers')>()),
  useWhatsAppNumbers: () => ({ numbers: h.loading ? [] : h.numbers, loading: h.loading }),
}));
vi.mock('@/lib/auth/client', () => ({
  authFetch: async (url: string, init?: { method?: string; body?: string }) => {
    if (init?.method !== 'POST') return Response.json({});
    h.sent.push({ url, body: JSON.parse(init.body!) });
    return Response.json(h.answer.body, { status: h.answer.status });
  },
}));
vi.mock('@/lib/data/client', () => {
  const carousel = { id: 't', name: 'New', status: 'APPROVED', template_kind: 'carousel', body_text: 'Hi', waba_id: 'w', cards: [{ body: '', buttons: [] }] };
  const from = (table: string) => {
    const chain: Record<string, unknown> = { then: (done: (r: unknown) => unknown) => Promise.resolve({ data: table === 'message_templates' ? [carousel] : [], error: null }).then(done) };
    for (const m of ['select', 'eq', 'order', 'is', 'in', 'limit']) chain[m] = () => chain;
    return chain;
  };
  return { createClient: () => ({ from }) };
});
vi.mock('@/components/ui/option-select', () => ({
  OptionSelect: (props: { 'aria-label'?: string; onValueChange: (value: string) => void }) => { h.pick[props['aria-label'] ?? ''] = props.onValueChange; return null; },
}));
vi.mock('@/components/ui/button', () => ({
  Button: ({ children, disabled, variant, onClick }: { children?: React.ReactNode; disabled?: boolean; variant?: string; onClick?: () => void }) => {
    if (!variant) h.press = disabled ? null : onClick ?? null;
    return <button disabled={disabled}>{children}</button>;
  },
}));
vi.mock('@/components/ui/sheet', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Sheet: Pass, SheetContent: Pass, SheetDescription: Pass, SheetFooter: Pass, SheetHeader: Pass, SheetTitle: Pass };
});

import { NewArrivalsDialog } from '@/components/commerce/catalogue-admin/new-arrivals-dialog';
import { Step2SelectAudience } from './step2-select-audience';

const number = (id: string, over: object = {}) => ({ id, phone_number_id: id, waba_id: 'w', display_name: `Shop ${id}`, status: 'connected', removed: false, is_default: false, accessible: true, ...over });
const noop = () => {};
const render = (node: React.ReactNode) => {
  h.next = 0; h.effects = []; h.press = null;
  return renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={en as never}>{node}</NextIntlClientProvider>);
};
const settle = async () => { h.effects.forEach((run) => run()); await new Promise((done) => setTimeout(done)); };

beforeEach(() => {
  Object.assign(h, { cells: [], sent: [], loading: false, pick: {}, answer: { status: 200, body: { count: 4, id: 'c' } } });
  h.numbers = [number('A', { is_default: true, accessible: false }), number('B')];
});

const step2 = (props: Partial<React.ComponentProps<typeof Step2SelectAudience>> = {}) =>
  <Step2SelectAudience audience={{ type: 'all' }} onUpdate={noop} onNext={noop} onBack={noop} templateWaba="w" {...props} />;

it('the audience step counts for the number that would send, once the numbers are known', async () => {
  h.loading = true;
  render(step2());
  await settle();
  expect(h.sent).toEqual([]);
  h.loading = false;
  render(step2());
  await settle();
  expect(h.sent.map((s) => [s.url, s.body.whatsappConfigId])).toEqual([['/api/broadcasts/reach', 'B']]);
  expect(render(step2())).not.toContain(en.Broadcasts.wizard.scheduleSend.reachFailed);
});

it('the audience step counts for a chosen number, and for the default when it may be used', async () => {
  h.numbers = [number('A', { is_default: true }), number('B')];
  for (const props of [{ fromNumberId: 'B' }, {}]) { h.cells = []; render(step2(props)); await settle(); }
  expect(h.sent.map((s) => s.body.whatsappConfigId)).toEqual(['B', undefined]);
});

const texts = en.Commerce.catalogue.newArrivals;
async function sendArrivals() {
  const dialog = <NewArrivalsDialog open onOpenChange={noop} productIds={['p']} onDone={noop} />;
  render(dialog);
  await settle();
  render(dialog);
  h.pick[texts.template]('t');
  const form = render(dialog);
  h.press!();
  await new Promise((done) => setTimeout(done));
  return { form, after: render(dialog) };
}

it('new arrivals go out from a number the member may use, which the form shows', async () => {
  const { form } = await sendArrivals();
  expect(form).toContain('Shop B');
  expect(form).not.toContain('Shop A');
  expect(h.sent.map((s) => [s.url, s.body.whatsappConfigId])).toEqual([['/api/commerce/new-arrivals', 'B']]);
});

it('new arrivals leave the default to the server, and show a refusal in the language of the member', async () => {
  h.numbers = [number('A', { is_default: true }), number('B')];
  h.answer = { status: 403, body: { error: 'server text', code: 'number_not_allowed' } };
  const { after } = await sendArrivals();
  expect(h.sent[0].body).not.toHaveProperty('whatsappConfigId');
  expect(after).toContain(en.Campaigns.actions.errors.number_not_allowed);
  expect(after).not.toContain('server text');
});
