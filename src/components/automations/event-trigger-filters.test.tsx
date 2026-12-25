import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import en from '../../../messages/en.json';
import { EventTriggerFilters } from './event-trigger-filters';

const render = (config: Record<string, unknown>) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en}>
    <EventTriggerFilters trigger="order_paid" config={config} onChange={() => {}} />
  </NextIntlClientProvider>,
);

describe('EventTriggerFilters order source', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('offers no Shopify or WooCommerce source and shows no notice by default', () => {
    const html = render({});
    expect(html).not.toContain('Shopify');
    expect(html).not.toContain('WooCommerce');
    expect(html).not.toContain('event-source-never-fires');
  });

  it('keeps a saved Shopify source visible and says it never fires', () => {
    const html = render({ source: 'shopify' });
    expect(html).toContain('Shopify (never fires)');
    expect(html).toContain('data-testid="event-source-never-fires"');
    expect(html).toContain('Never fires: Shopify orders are not saved as orders in Bodhinox yet.');
  });

  it('with the public switch on, says what a store source does instead of a warning', () => {
    vi.stubEnv('NEXT_PUBLIC_EXTERNAL_ORDERS_ENABLED', 'true');
    const html = render({ source: 'shopify' });
    expect(html).toContain('Runs only for orders saved from your Shopify store.');
    expect(html).toContain('A buyer with no WhatsApp chat yet gets nothing');
    expect(html).toContain('event_order_number');
    expect(html).not.toContain('event-source-never-fires');
    expect(html).not.toContain('(never fires)');
    expect(render({ source: 'storefront' })).not.toContain('Runs only for orders saved');
  });

  it('shows no notice for a live source', () => {
    expect(render({ source: 'storefront' })).not.toContain('event-source-never-fires');
  });
});
