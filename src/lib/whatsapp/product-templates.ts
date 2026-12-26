/**
 * Product templates (backlog 75): marketing templates that show one product, several products or the whole catalogue.
 * The products are chosen when a campaign is made, never in the template, and only a campaign sends these templates.
 *
 * PRODUCT_TEMPLATES_ENABLED (web and worker), off unless exactly "true": such a template can be made and a campaign created
 * with it. A campaign that already has products keeps sending after the switch is turned off: the sender never reads it.
 *
 * Meta's pages: developers.facebook.com/documentation/business-messaging/whatsapp/catalogs/spm-template-messages,
 * mpm-template-messages and catalog-template-messages. No server-only imports: the editor and the wizard use this too.
 */
import type { TemplateKind } from '@/types';

export type ProductTemplateKind = Extract<TemplateKind, 'product' | 'product_list' | 'catalog'>;

/** The one button of each kind. Meta fixes its text, so it is implied by the kind and never stored. */
export const PRODUCT_TEMPLATE_BUTTONS: Record<ProductTemplateKind, { type: 'spm' | 'MPM' | 'CATALOG'; text: string }> = {
  product: { type: 'spm', text: 'View' },
  product_list: { type: 'MPM', text: 'View items' },
  catalog: { type: 'CATALOG', text: 'View catalog' },
};

export const PRODUCT_TEMPLATE_LIMITS = {
  /** The text of a single-product template. */
  productBody: 160,
  products: 30,
  sections: 10,
  sectionTitle: 24,
  retailerId: 200,
} as const;

export function productTemplatesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PRODUCT_TEMPLATES_ENABLED === 'true';
}

export function isProductTemplateKind(kind: unknown): kind is ProductTemplateKind {
  return typeof kind === 'string' && Object.hasOwn(PRODUCT_TEMPLATE_BUTTONS, kind);
}

/**
 * The products of one campaign, by their id in the Meta catalogue. One product and the picture of the full catalogue are one
 * section with one product; the first product of a list gives its picture.
 */
export interface CampaignProducts {
  sections: { title: string; productRetailerIds: string[] }[];
}

/** What a send needs: the products, and the catalogue of the sending number they were just found in (refused without it). */
export interface SendProducts extends CampaignProducts {
  catalogId?: string;
}

export const campaignProductIds = (products: CampaignProducts): string[] => products.sections.flatMap((s) => s.productRetailerIds);

/** Products from an untrusted request or a stored campaign, within Meta's limits; null when they are not usable. */
export function readCampaignProducts(raw: unknown): CampaignProducts | null {
  const list = (raw as { sections?: unknown } | null | undefined)?.sections;
  if (!Array.isArray(list) || list.length < 1 || list.length > PRODUCT_TEMPLATE_LIMITS.sections) return null;
  const sections: CampaignProducts['sections'] = [];
  const seen = new Set<string>();
  for (const section of list as ({ title?: unknown; productRetailerIds?: unknown } | null)[]) {
    const title = section?.title ?? '';
    const ids = section?.productRetailerIds;
    if (typeof title !== 'string' || title.trim().length > PRODUCT_TEMPLATE_LIMITS.sectionTitle) return null;
    if (!Array.isArray(ids) || ids.length < 1) return null;
    for (const id of ids) {
      // A product may be in one message only once.
      if (typeof id !== 'string' || !id.trim() || id.length > PRODUCT_TEMPLATE_LIMITS.retailerId || seen.has(id)) return null;
      seen.add(id);
      if (seen.size > PRODUCT_TEMPLATE_LIMITS.products) return null;
    }
    sections.push({ title: title.trim(), productRetailerIds: ids as string[] });
  }
  return { sections };
}

/** Whether these products fit the kind: exactly one, or a list whose every section has a title. */
export function productsFitKind(kind: ProductTemplateKind, products: CampaignProducts | null | undefined): products is CampaignProducts {
  if (!products) return false;
  return kind === 'product_list' ? products.sections.every((s) => s.title) : campaignProductIds(products).length === 1;
}
