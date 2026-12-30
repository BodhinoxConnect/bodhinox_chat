import { describe, expect, it } from 'vitest';
import type { MessageTemplate } from '@/types';
import { productTemplatesEnabled, readCampaignProducts } from './product-templates';
import { buildMetaTemplatePayload } from './template-components';
import { buildSendComponents } from './template-send-builder';
import { parseCampaignSendExtras, parseSendTimeParams, storedCampaignSendExtras, templateSendRefusal, type TemplateSendSurface } from './template-send-params';
import { validateTemplatePayload, type TemplatePayload } from './template-validators';

// The expected bodies are the examples of Meta's three pages (named parameters written as numbered ones, which is what we send).
const base = { language: 'en_US', category: 'Marketing' as const };
const single: TemplatePayload = { ...base, name: 'spm_template', template_kind: 'product', body_text: 'Use code {{1}} to get {{2}} off our newest succulent!',
  footer_text: 'Offer ends September 22, 2024', sample_values: { body: ['15OFF', '15%'] } };
const several: TemplatePayload = { ...base, name: 'abandoned_cart', template_kind: 'product_list', header_type: 'text', header_content: 'Forget something?',
  body_text: 'Looks like you left these items in your cart, still interested? Use code {{1}} to get 10% off!', sample_values: { body: ['10OFF'] } };
const catalogue: TemplatePayload = { ...base, name: 'intro_catalog_offer', template_kind: 'catalog', footer_text: 'Best grocery deals on WhatsApp!',
  body_text: 'Get Rs {{1}} off on all orders above {{2}}Rs! Valid for your first {{3}} orders!', sample_values: { body: ['100', '400', '3'] } };
const row = (p: TemplatePayload) => p as unknown as MessageTemplate;
const one = (id: string) => ({ catalogId: '194836987003835', sections: [{ title: '', productRetailerIds: [id] }] });

describe('creating product templates', () => {
  it('sends Meta the documented components', () => {
    for (const p of [single, several, catalogue]) expect(() => validateTemplatePayload(p)).not.toThrow();
    expect(buildMetaTemplatePayload(single).components).toEqual([
      { type: 'header', format: 'product' },
      { type: 'body', text: single.body_text, example: { body_text: [['15OFF', '15%']] } },
      { type: 'footer', text: 'Offer ends September 22, 2024' },
      { type: 'buttons', buttons: [{ type: 'spm', text: 'View' }] },
    ]);
    expect(buildMetaTemplatePayload(several).components).toEqual([
      { type: 'HEADER', format: 'TEXT', text: 'Forget something?' },
      { type: 'BODY', text: several.body_text, example: { body_text: [['10OFF']] } },
      { type: 'BUTTONS', buttons: [{ type: 'MPM', text: 'View items' }] },
    ]);
    expect(buildMetaTemplatePayload(catalogue).components).toEqual([
      { type: 'BODY', text: catalogue.body_text, example: { body_text: [['100', '400', '3']] } },
      { type: 'FOOTER', text: 'Best grocery deals on WhatsApp!' },
      { type: 'BUTTONS', buttons: [{ type: 'CATALOG', text: 'View catalog' }] },
    ]);
  });

  it('refuses what Meta does not allow', () => {
    const bad: TemplatePayload[] = [
      { ...single, body_text: 'x'.repeat(161), sample_values: undefined },
      { ...single, category: 'Utility' },
      { ...single, header_type: 'text', header_content: 'Hi' },
      { ...single, buttons: [{ type: 'QUICK_REPLY', text: 'Hi' }] },
      { ...several, header_type: undefined, header_content: undefined },
      { ...several, header_content: 'Hi {{1}}', sample_values: { body: ['10OFF'], header: ['Pablo'] } },
      { ...catalogue, body_text: 'x'.repeat(1025), sample_values: undefined },
    ];
    for (const p of bad) expect(() => validateTemplatePayload(p)).toThrow();
    expect(() => validateTemplatePayload({ ...single, body_text: 'x'.repeat(160), sample_values: undefined })).not.toThrow();
  });
});

describe('sending product templates', () => {
  it('sends the documented components', () => {
    expect(buildSendComponents(row(single), { body: ['25OFF', '25%'], products: one('nqryix03ez') })).toEqual([
      { type: 'header', parameters: [{ type: 'product', product: { product_retailer_id: 'nqryix03ez', catalog_id: '194836987003835' } }] },
      { type: 'body', parameters: [{ type: 'text', text: '25OFF' }, { type: 'text', text: '25%' }] },
    ]);
    expect(buildSendComponents(row(several), { body: ['10OFF'], products: { catalogId: '1', sections: [
      { title: 'Popular Bundles', productRetailerIds: ['2lc20305pt', 'nseiw1x3ch'] }, { title: 'Premium Packages', productRetailerIds: ['n6k6x0y7oe'] }] } })).toEqual([
      { type: 'body', parameters: [{ type: 'text', text: '10OFF' }] },
      { type: 'button', sub_type: 'mpm', index: 0, parameters: [{ type: 'action', action: { thumbnail_product_retailer_id: '2lc20305pt', sections: [
        { title: 'Popular Bundles', product_items: [{ product_retailer_id: '2lc20305pt' }, { product_retailer_id: 'nseiw1x3ch' }] },
        { title: 'Premium Packages', product_items: [{ product_retailer_id: 'n6k6x0y7oe' }] }] } }] },
    ]);
    expect(buildSendComponents(row(catalogue), { body: ['100', '400', '3'], products: one('2lc20305pt') })[1]).toEqual(
      { type: 'button', sub_type: 'CATALOG', index: 0, parameters: [{ type: 'action', action: { thumbnail_product_retailer_id: '2lc20305pt' } }] });
  });

  it('refuses a send without products, or without the catalogue they were found in', () => {
    for (const p of [single, several, catalogue]) {
      expect(() => buildSendComponents(row(p), { body: ['a', 'b', 'c'] })).toThrow(/campaign/);
      expect(() => buildSendComponents(row(p), { body: ['a', 'b', 'c'], products: { sections: one('x').sections } })).toThrow(/campaign/);
    }
  });

  it('is refused by every sender but a campaign that chose products', () => {
    for (const kind of ['product', 'product_list', 'catalog'] as const) {
      for (const surface of ['inbox', 'api', 'campaign', 'automation', 'flow'] as TemplateSendSurface[])
        expect(templateSendRefusal({ template_kind: kind }, surface)).toMatch(/campaign/);
      expect(templateSendRefusal({ template_kind: kind, body_text: 'Hi' }, 'campaign', { products: true })).toBeNull();
    }
    // The inbox and the public API cannot hand products to the builder.
    const parsed = parseSendTimeParams({ products: one('x') });
    expect(parsed.ok && parsed.value).toEqual({});
  });
});

describe('chosen products', () => {
  const list = (sections: number, each: number) => ({ sections: Array.from({ length: sections }, (_, s) => ({ title: `S${s}`,
    productRetailerIds: Array.from({ length: each }, (_, i) => `p${s}-${i}`) })) });
  it('keeps to 30 products, 10 sections and 24 characters, each product once', () => {
    expect(readCampaignProducts(list(10, 3))).not.toBeNull();
    expect(readCampaignProducts(list(1, 30))).not.toBeNull();
    for (const bad of [list(11, 1), list(1, 31), list(0, 0), list(1, 0), null, 'x', { sections: [null] },
      { sections: [{ title: 'x'.repeat(25), productRetailerIds: ['a'] }] },
      { sections: [{ title: 'A', productRetailerIds: ['a'] }, { title: 'B', productRetailerIds: ['a'] }] }])
      expect(readCampaignProducts(bad)).toBeNull();
  });
  it('are kept with the campaign and read back by the worker, without a catalogue from the browser', () => {
    const parsed = parseCampaignSendExtras({ products: one('a') });
    const wanted = { sections: [{ title: '', productRetailerIds: ['a'] }] };
    expect(parsed.ok && parsed.value.products).toEqual(wanted);
    expect(storedCampaignSendExtras(JSON.parse(JSON.stringify(wanted && { products: wanted }))).products).toEqual(wanted);
    expect(parseCampaignSendExtras({ products: list(11, 1) }).ok).toBe(false);
  });
  it('needs the switch to be exactly "true"', () => {
    expect([productTemplatesEnabled({}), productTemplatesEnabled({ PRODUCT_TEMPLATES_ENABLED: '1' }), productTemplatesEnabled({ PRODUCT_TEMPLATES_ENABLED: 'true' })]).toEqual([false, false, true]);
  });
});
