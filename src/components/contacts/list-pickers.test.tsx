// v3.1-b: every place that offers lists to choose from leaves out one a frozen segment is still being copied into, or
// whose copy failed. No DOM in the unit suite: rendered to text twice, with state kept by call order and effects in between.
import React from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ cells: [] as unknown[], next: 0, effects: [] as (() => unknown)[], choose: null as null | ((value: string) => void) }));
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
const lists = vi.hoisted(() => [
  { id: 'l1', name: 'Ready list', member_count: 3, created_at: '', freeze_state: null },
  { id: 'l2', name: 'Copying list', member_count: 0, created_at: '', freeze_state: 'pending' as const },
  { id: 'l3', name: 'Failed list', member_count: 0, created_at: '', freeze_state: 'failed' as const },
]);
vi.mock('@/lib/audience/client', async (original) => ({
  ...(await original<typeof import('@/lib/audience/client')>()),
  fetchLists: async () => lists, fetchSegments: async () => [], previewSegment: async () => ({ total: 0, sendable: 0 }), audienceReach: async () => null,
}));
vi.mock('@/lib/auth/client', () => ({ authFetch: async () => Response.json({}) }));
vi.mock('@/lib/data/client', () => {
  // One approved carousel template with one card, so the new arrivals form is shown.
  const carousel = { id: 't', name: 'New', status: 'APPROVED', template_kind: 'carousel', body_text: 'Hi', cards: [{ body: '', buttons: [] }] };
  const from = (table: string) => {
    const data = table === 'message_templates' ? [carousel] : [];
    const chain: Record<string, unknown> = { then: (done: (r: unknown) => unknown) => Promise.resolve({ data, error: null, count: 0 }).then(done) };
    for (const m of ['select', 'eq', 'order', 'is', 'in', 'limit']) chain[m] = () => chain;
    return chain;
  };
  return { createClient: () => ({ from }) };
});
vi.mock('@/components/ui/option-select', () => ({
  OptionSelect: ({ options, onValueChange }: { options: { value: string; label: React.ReactNode }[]; onValueChange: (value: string) => void }) => {
    // The one that asks who gets it: everyone, a segment or a list.
    if (options.some((o) => o.value === 'list')) h.choose = onValueChange;
    return <ul>{options.map((o) => <li key={o.value}>{o.label}</li>)}</ul>;
  },
}));
vi.mock('@/components/ui/sheet', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Sheet: Pass, SheetContent: Pass, SheetDescription: Pass, SheetFooter: Pass, SheetHeader: Pass, SheetTitle: Pass };
});

import { Step2SelectAudience } from '@/components/broadcasts/step2-select-audience';
import { NewArrivalsDialog } from '@/components/commerce/catalogue-admin/new-arrivals-dialog';
import { pickableLists } from '@/lib/audience/client';
import { SegmentBuilderDialog } from './segment-builder-dialog';

const noop = () => {};
const render = (node: React.ReactNode) => {
  h.next = 0;
  h.effects = [];
  return renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={{}} onError={noop}
    getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>{node}</NextIntlClientProvider>);
};
async function offered(node: React.ReactNode, choose?: string) {
  h.cells = [];
  render(node);
  h.effects.forEach((run) => run());
  await new Promise((done) => setTimeout(done));
  if (choose) {
    render(node);
    h.choose?.(choose);
  }
  const html = render(node);
  return lists.map((l) => l.name).filter((name) => html.includes(name));
}
const builder = (listIds: string[]) => (
  <SegmentBuilderDialog open onOpenChange={noop} segment={null} tags={[]} lists={lists} campaigns={[]} customFields={[]} onSaved={noop}
    initialConditions={[{ field: 'list', op: 'in_none', listIds }]} />);

it('the campaign audience, new arrivals and the segment builder offer only a finished list', async () => {
  expect(await offered(<Step2SelectAudience audience={{ type: 'list' }} onUpdate={noop} onNext={noop} onBack={noop} />)).toEqual(['Ready list']);
  expect(await offered(<NewArrivalsDialog open onOpenChange={noop} productIds={['p']} onDone={noop} />, 'list')).toEqual(['Ready list']);
  expect(await offered(builder([]))).toEqual(['Ready list']);
});

it('a saved choice stays visible, so it can be taken out', async () => {
  expect(await offered(builder(['l3']))).toEqual(['Ready list', 'Failed list']);
  expect(pickableLists(lists, ['l2']).map((l) => l.id)).toEqual(['l1', 'l2']);
});
