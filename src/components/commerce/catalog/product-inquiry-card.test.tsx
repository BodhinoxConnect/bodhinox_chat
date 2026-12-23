// v3.0-h: the product card above a customer's question, as the chat bubble shows it, and the dialog's Carousel tab.
// No DOM in the unit suite: the tree is rendered to text twice, with state kept by call order and effects run in between.
import React from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ cells: [] as unknown[], next: 0, effects: [] as (() => unknown)[], fetch: vi.fn() }));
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
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));
vi.mock('@/components/ui/sheet', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Sheet: Pass, SheetContent: Pass, SheetDescription: Pass, SheetFooter: Pass, SheetHeader: Pass, SheetTitle: Pass };
});

import { MessageBubble } from '@/components/inbox/message-bubble';
import type { Message } from '@/types';
import en from '../../../../messages/en.json';
import { SendProductDialog } from './send-product-dialog';

const t = en.Inbox.productInquiry;
const shirt = { id: 'p1', name: 'Blue shirt', price_minor: 49950, currency: 'INR', image_url: null };
let serial = 0;
/** A new id each time: the card remembers its answer per message. */
const question = (over: Partial<Message> = {}): Message => ({
  id: `m${++serial}`, conversation_id: 'c', sender_type: 'customer', content_type: 'text', content_text: 'Is this available?',
  status: 'delivered', created_at: '2027-01-01T12:00:00Z', referred_product_retailer_id: 'SKU-SECRET', ...over,
});
const render = (node: React.ReactNode) => {
  h.next = 0;
  h.effects = [];
  return renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} timeZone="UTC">{node}</NextIntlClientProvider>);
};
/** Mounts the bubble, lets its effects and their requests finish, and returns what is then on screen. */
async function mount(message: Message) {
  h.cells = [];
  const node = <MessageBubble message={message} />;
  expect(render(node)).not.toContain('data-product-inquiry');
  h.effects.forEach((run) => run());
  await new Promise((done) => setTimeout(done));
  return render(node);
}

beforeEach(() => h.fetch.mockReset().mockImplementation(async () => Response.json({ product: shirt })));
afterEach(() => vi.unstubAllEnvs());

describe('the product a customer asked about', () => {
  it('shows the label, name and price above the text', async () => {
    const message = question();
    const html = await mount(message);
    expect(h.fetch.mock.calls).toEqual([[`/api/inbox/messages/${message.id}/product`]]);
    for (const text of [t.label, 'Blue shirt', '499.50']) expect(html).toContain(text);
    expect(html.indexOf('Blue shirt')).toBeLessThan(html.indexOf('Is this available?'));
    expect(html).not.toContain('SKU-SECRET');
  });

  it('says so when no catalogue has the product', async () => {
    h.fetch.mockImplementation(async () => Response.json({ product: null }));
    const html = await mount(question());
    expect(html).toContain(t.label);
    expect(html).toContain(t.notFound);
    expect(html).toContain('Is this available?');
  });

  it('shows only the text on a 404 (switch off), and does not ask again', async () => {
    h.fetch.mockImplementation(async () => Response.json({ error: 'not_found' }, { status: 404 }));
    const message = question();
    for (let i = 0; i < 2; i++) {
      const html = await mount(message);
      expect(html).toContain('Is this available?');
      expect(html).not.toContain('data-product-inquiry');
    }
    expect(h.fetch).toHaveBeenCalledOnce();
  });

  it('asks nothing for team, deleted and ordinary messages', async () => {
    for (const over of [{ sender_type: 'agent' }, { sender_type: 'bot' }, { deleted_by_customer_at: '2027-01-01T12:01:00Z' },
      { deleted_by_customer_at: '2027-01-01T12:01:00Z', content_text: undefined }, { referred_product_retailer_id: null },
      { referred_product_retailer_id: undefined }] as Partial<Message>[])
      expect(await mount(question(over))).not.toContain('data-product-inquiry');
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('asks once for two mounts of one message', async () => {
    const message = question();
    await mount(message);
    expect(await mount(message)).toContain('Blue shirt');
    expect(h.fetch).toHaveBeenCalledOnce();
  });

  it('a later mount tries again after a server or network error', async () => {
    const message = question();
    h.fetch.mockImplementationOnce(async () => new Response('', { status: 503 })).mockRejectedValueOnce(new TypeError('offline'));
    for (let i = 0; i < 2; i++) expect(await mount(message)).not.toContain('data-product-inquiry');
    expect(await mount(message)).toContain('Blue shirt');
    expect(h.fetch).toHaveBeenCalledTimes(3);
  });
});

describe('the Carousel tab of Send products', () => {
  const tabs = () => {
    h.cells = [];
    const html = render(<SendProductDialog open onOpenChange={() => undefined} conversationId="c" />);
    return [...html.matchAll(/<button[^>]*role="tab"[^>]*>([\s\S]*?)<\/button>/g)].map(([, body]) => body.split(/<[^>]*>/).join(''));
  };
  const kinds = en.Commerce.catalog.sendDialog.kinds;

  it('is there only while NEXT_PUBLIC_PRODUCT_CAROUSEL_ENABLED is exactly true', () => {
    for (const value of ['', 'false', '1']) {
      vi.stubEnv('NEXT_PUBLIC_PRODUCT_CAROUSEL_ENABLED', value);
      expect(tabs()).toEqual([kinds.product, kinds.product_list, kinds.catalog]);
    }
    vi.stubEnv('NEXT_PUBLIC_PRODUCT_CAROUSEL_ENABLED', 'true');
    expect(tabs()).toEqual([kinds.product, kinds.product_list, kinds.catalog, kinds.product_carousel]);
  });
});
