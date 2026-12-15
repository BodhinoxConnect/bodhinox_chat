import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json';
import { EventTriggerFilters } from './event-trigger-filters';

const render = (config: Record<string, unknown>) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en}>
    <EventTriggerFilters trigger="order_paid" config={config} onChange={() => {}} />
  </NextIntlClientProvider>,
);

describe('EventTriggerFilters order source', () => {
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

  it('shows no notice for a live source', () => {
    expect(render({ source: 'storefront' })).not.toContain('event-source-never-fires');
  });
});
