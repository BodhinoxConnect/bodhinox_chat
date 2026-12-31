// v3.4-b: "Suggested by AI from a call": nothing without suggestions, Use with the value shown, Dismiss, a changed value, no double press.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn(), toast: vi.fn() }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', async (original) => {
  const actual = await original<typeof import('next-intl')>();
  return { ...actual, useTranslations: (namespace: never) => actual.createTranslator({ locale: 'en', messages: en as never, namespace }) };
});
vi.mock('@/lib/format/use-formatter', () => ({ useFormatter: () => ({ dateTime: () => '4 Jan 2027' }) }));
vi.mock('sonner', () => ({ toast: { error: h.toast } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));

import en from '../../../messages/en.json';
import type { AiContactSuggestion } from '@/lib/contacts/ai-suggestions';
import { elements, find, text } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { AiSuggestionsCard, AiSuggestionsList } from './ai-suggestions-card';

const item = (id: string, over: Partial<AiContactSuggestion> = {}): AiContactSuggestion => ({
  id, field: 'company', field_name: null, current: 'Old Traders', value: 'New Traders', call_id: 'call', call_started_at: '2027-01-04T10:00:00Z', created_at: '2027-01-04T10:05:00Z', ...over });
type ListProps = React.ComponentProps<typeof AiSuggestionsList>;

let waiting: AiContactSuggestion[];
let answer: () => Response | Promise<Response>;
const posts = () => h.fetch.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url, init]) => ({ url, body: JSON.parse(init.body) }));
const reads = () => h.fetch.mock.calls.filter(([, init]) => init?.method !== 'POST').length;
beforeEach(() => {
  waiting = [item('s1')];
  answer = () => Response.json({ status: 'used' });
  h.toast.mockReset();
  h.fetch.mockReset().mockImplementation(async (_url: string, init?: RequestInit) => (init?.method === 'POST' ? answer() : Response.json({ suggestions: waiting, can_decide: true })));
});

async function card() {
  const onUsed = vi.fn();
  const page = mount(() => AiSuggestionsCard({ contactId: 'c1', onUsed }));
  await page.settle();
  const drawn = () => elements(page.result());
  return { page, onUsed, list: () => find(drawn(), 'AiSuggestionsList')?.props as unknown as ListProps | undefined,
    status: () => find(drawn(), 'p', (p) => p.role === 'status')!.props, root: () => drawn()[0].props };
}

describe('the card', () => {
  it('shows nothing when there are none, also with the switch off or without an answer', async () => {
    waiting = [];
    const { list, root, status } = await card();
    expect(list()).toBeUndefined();
    expect(root().className).toContain('sr-only');
    expect(text(status().children)).toBe('');
    h.fetch.mockImplementation(async () => Response.json({}, { status: 403 }));
    expect((await card()).list()).toBeUndefined();
  });

  it('says politely that something waits', async () => {
    const { status } = await card();
    expect(text(status().children)).toBe('1 suggestion by AI from a call');
    expect(status().className).toBe('sr-only');
  });

  it('uses one with the value it showed, then loads again and tells the page', async () => {
    const { page, onUsed, list, status } = await card();
    waiting = [];
    list()!.onDecide(list()!.items[0], 'use');
    await page.settle();
    expect(posts()).toEqual([{ url: '/api/contacts/c1/ai-suggestions/s1', body: { action: 'use', current: 'Old Traders' } }]);
    expect(onUsed).toHaveBeenCalledTimes(1);
    expect(list()).toBeUndefined();
    expect(text(status().children)).toBe('Saved to the contact.');
  });

  it('sends null for an empty field', async () => {
    waiting = [item('s1', { current: null })];
    const { page, list } = await card();
    list()!.onDecide(list()!.items[0], 'use');
    await page.settle();
    expect(posts()[0].body).toEqual({ action: 'use', current: null });
  });

  it('dismisses one and keeps the others', async () => {
    waiting = [item('s1'), item('s2')];
    const { page, onUsed, list } = await card();
    waiting = [item('s2')];
    list()!.onDecide(list()!.items[0], 'dismiss');
    await page.settle();
    expect(posts()[0].body).toEqual({ action: 'dismiss' });
    expect(list()!.items.map((x) => x.id)).toEqual(['s2']);
    expect(onUsed).not.toHaveBeenCalled();
  });

  it('shows the new value and says so when the contact was edited meanwhile', async () => {
    const { page, onUsed, list, status } = await card();
    waiting = [item('s1', { current: 'Typed Traders' })];
    answer = () => Response.json({ code: 'changed' }, { status: 409 });
    list()!.onDecide(list()!.items[0], 'use');
    await page.settle();
    expect(reads()).toBe(2);
    expect(list()!.items[0].current).toBe('Typed Traders');
    expect(text(status().children)).toBe(en.Contacts.aiSuggestions.errors.changed);
    expect(status().className).not.toContain('sr-only');
    expect(onUsed).not.toHaveBeenCalled();
    answer = () => Response.json({ status: 'used' });
    list()!.onDecide(list()!.items[0], 'use');
    await page.settle();
    expect(posts()[1].body.current).toBe('Typed Traders');
  });

  it('says it in a message when a teammate decided the last one', async () => {
    const { page, list } = await card();
    waiting = [];
    answer = () => Response.json({ code: 'decided' }, { status: 409 });
    list()!.onDecide(list()!.items[0], 'dismiss');
    await page.settle();
    expect(h.toast).toHaveBeenCalledWith(en.Contacts.aiSuggestions.errors.decided);
    expect(list()).toBeUndefined();
  });

  it('sends once however often it is pressed', async () => {
    let finish!: (r: Response) => void;
    answer = () => new Promise((resolve) => { finish = resolve; });
    const { page, list } = await card();
    const press = list()!;
    press.onDecide(press.items[0], 'use');
    press.onDecide(press.items[0], 'use');
    press.onDecide(press.items[0], 'dismiss');
    await page.settle();
    expect(list()!.busy).toBe(true);
    finish(Response.json({ status: 'used' }));
    await page.settle();
    expect(posts()).toHaveLength(1);
    expect(list()!.busy).toBe(false);
  });
});

describe('a suggestion', () => {
  const html = (over: Partial<ListProps> = {}) => renderToStaticMarkup(<AiSuggestionsList items={[item('s1', { current: null }), item('s2', { field: 'custom:x', field_name: 'Plan' })]} canDecide busy={false} onDecide={() => {}} {...over} />);
  it('names the field, both values and the call, and what each button is for', () => {
    const drawn = html();
    for (const part of ['Company', 'Empty', 'New Traders', 'Plan', 'Old Traders', 'Heard in a call on 4 Jan 2027', 'aria-label="Use the suggestion for Plan"', 'aria-label="Dismiss the suggestion for Company"'])
      expect(drawn).toContain(part);
  });
  it('has no buttons for a member who may only read', () => {
    expect(html({ canDecide: false })).not.toContain('<button');
  });
});
