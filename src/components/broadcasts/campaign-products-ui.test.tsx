// Product templates (backlog 75) on screen: the products of step 3, when Next opens, and what the preview shows.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import en from '../../../messages/en.json';
import type { MessageTemplate, TemplateKind } from '@/types';

vi.mock('@/components/appointments/booking-page-link-picker', () => ({ BookingPageLinkPicker: () => null }));
vi.mock('@/components/commerce/catalog/product-picker', () => ({
  ProductPicker: ({ disabled, whatsappConfigId }: { disabled?: boolean; whatsappConfigId?: string }) => <i data-picker={whatsappConfigId ?? 'default'} data-full={String(!!disabled)} />,
}));
import { TemplatePreview } from '@/components/templates/template-preview';
import type { TemplateDraftInput } from '@/components/templates/types';
import type { CampaignProducts, ProductTemplateKind } from '@/lib/whatsapp/product-templates';
import { CampaignProductsField, campaignProductsReady } from './campaign-products-field';
import { Step3Personalize } from './step3-personalize';

const render = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>{node}</NextIntlClientProvider>);
const field = (kind: ProductTemplateKind, products?: CampaignProducts) => ({
  kind, products, onChange: vi.fn(), names: { 'sku-1': 'Blue shirt' }, onNames: vi.fn(), fromNumberId: 'num-1', onFromNumberChange: vi.fn(),
});
const one: CampaignProducts = { sections: [{ title: '', productRetailerIds: ['sku-1'] }] };

describe('the products of a campaign', () => {
  it('are complete with one product, or with a title and a product in every section', () => {
    expect(campaignProductsReady('product', undefined)).toBe(false);
    expect(campaignProductsReady('product', one)).toBe(true);
    expect(campaignProductsReady('catalog', one)).toBe(true);
    expect(campaignProductsReady('product_list', one)).toBe(false);
    expect(campaignProductsReady('product_list', { sections: [{ title: 'New', productRetailerIds: ['sku-1'] }] })).toBe(true);
    expect(campaignProductsReady('product_list', { sections: [{ title: 'New', productRetailerIds: ['sku-1'] }, { title: 'Sale', productRetailerIds: [] }] })).toBe(false);
  });

  it('show the chosen name and read the catalogue of the sending number', () => {
    const out = render(<CampaignProductsField {...field('product', one)} />);
    expect(out).toContain('Blue shirt');
    expect(out).toContain('data-picker="num-1"');
    expect(out).not.toContain('campaign-section-0');
  });

  it('close the pickers at 30 products and ask for section titles', () => {
    const ids = Array.from({ length: 30 }, (_, i) => `p${i}`);
    const out = render(<CampaignProductsField {...field('product_list', { sections: [{ title: '', productRetailerIds: ids }] })} />);
    expect(out).toContain('data-full="true"');
    expect(out).toContain('id="campaign-section-0"');
    expect(out).toContain('Give every section a title');
  });
});

it('Next in step 3 waits for the products', () => {
  const template = { id: 't', name: 'shirt', status: 'APPROVED', template_kind: 'product', body_text: 'Look at this' } as MessageTemplate;
  const next = (products?: CampaignProducts) => render(<Step3Personalize template={template} variables={{}} onUpdate={vi.fn()} headerMediaUrl="" onHeaderMediaUrlChange={vi.fn()}
    onNext={vi.fn()} onBack={vi.fn()} sendExtras={{ products }} productChoice={field('product')} />).match(/<button[^>]*>(?:(?!<\/button>).)*Next/)?.[0] ?? 'none';
  expect(next()).toContain(' disabled=""');
  expect(next(one)).not.toContain(' disabled=""');
  expect(next(one)).not.toBe('none');
});

it.each([['product', 'View'], ['product_list', 'View items'], ['catalog', 'View catalog']] as [TemplateKind, string][])('the preview of a %s template has its product and fixed button', (template_kind, button) => {
  const out = render(<TemplatePreview template={{ name: 'x', category: 'Marketing', language: 'en_US', body_text: 'Look', template_kind, product_name: 'Blue shirt' } as unknown as TemplateDraftInput} />);
  expect(out).toContain('Blue shirt');
  expect(out).toContain(button);
  expect(out).not.toContain('<img');
});
