/**
 * The products of a product-template campaign (backlog 75), looked up in the catalogue linked to the campaign's own number and
 * in this workspace only: when the campaign is made, and again before each batch.
 */
import type { TenantContext, TenantTransaction } from '@/lib/db/tenant';
import { listProducts, type ProductPublic } from '@/lib/commerce/catalog';
import { storedCampaignSendExtras, CAMPAIGN_SEND_EXTRAS_KEY } from '@/lib/whatsapp/template-send-params';
import { campaignProductIds, isProductTemplateKind, productsFitKind, type CampaignProducts, type SendProducts } from '@/lib/whatsapp/product-templates';
import { pickTemplateRow } from '@/lib/whatsapp/template-body';
import { versionStillNeeded } from './ab-variants';
import { campaignNumberId } from './api-campaign';
import { numbersInUse } from './several-numbers';

/** The catalogue the inbox sends products from for this number (commerce/catalog-send prepare). */
async function numberCatalog(tx: TenantTransaction, accountId: string, whatsappConfigId: string | null | undefined) {
  if (!whatsappConfigId) return null;
  const [catalog] = await tx.$queryRaw<{ id: string; catalog_id: string }[]>`
    SELECT id::text AS id, catalog_id FROM whatsapp_catalogs
    WHERE account_id=${accountId}::uuid AND whatsapp_config_id=${whatsappConfigId}::uuid
    ORDER BY created_at DESC LIMIT 1`;
  return catalog ?? null;
}

/** What the wizard's product picker shows, from the catalogue of the number the campaign will send from (none = the default). */
export type CampaignProductChoice = Pick<ProductPublic, 'id' | 'retailer_id' | 'name' | 'price_minor' | 'currency' | 'image_url'>;

export async function listCampaignProducts(tx: TenantTransaction, scope: TenantContext, input: { whatsappConfigId: string | null; q: string }):
  Promise<CampaignProductChoice[]> {
  const { accountId } = scope;
  const catalog = await numberCatalog(tx, accountId, await campaignNumberId(tx, scope, input.whatsappConfigId, {}));
  if (!catalog) return [];
  const { products } = await listProducts(tx, accountId, { q: input.q || undefined, catalogRowId: catalog.id, limit: 50 });
  return products.map(({ id, retailer_id, name, price_minor, currency, image_url }) => ({ id, retailer_id, name, price_minor, currency, image_url }));
}

/** The products with the number's catalogue, or null when it has none, or one product is hidden or missing there. */
export async function resolveCampaignProducts(tx: TenantTransaction, accountId: string, whatsappConfigId: string | null | undefined,
  products: CampaignProducts): Promise<SendProducts | null> {
  const catalog = await numberCatalog(tx, accountId, whatsappConfigId);
  if (!catalog) return null;
  const ids = campaignProductIds(products);
  const [{ found }] = await tx.$queryRaw<{ found: number }[]>`
    SELECT count(*)::int AS found FROM products
    WHERE account_id=${accountId}::uuid AND catalog_row_id=${catalog.id}::uuid AND NOT is_hidden AND retailer_id=ANY(${ids}::text[])`;
  return found === ids.length ? { sections: products.sections, catalogId: catalog.catalog_id } : null;
}

/** 'products_missing': no products that fit its template were chosen, which only a new campaign can change. */
export type CampaignProductsProblem = 'products_missing' | 'products_unavailable';

/**
 * What a campaign may send now: its products with the number's catalogue, nothing when no template of it shows products, or
 * why it cannot send. `kinds` are the kinds of its template, or of each version of an A/B test. Those never have products, but
 * a template can get a product kind after the campaign was made (deleted and made again, or found by the sync).
 */
export async function campaignProductsNow(tx: TenantTransaction, accountId: string,
  /** All numbers it goes out from (backlog 74): the products must be in the same catalogue for each of them. */
  campaign: { kinds: unknown[]; products?: CampaignProducts; whatsappConfigIds: (string | null | undefined)[] }):
  Promise<{ products?: SendProducts; problem?: CampaignProductsProblem }> {
  const { products: chosen } = campaign;
  const kind = campaign.kinds.find(isProductTemplateKind);
  if (!kind && !chosen) return {};
  if (!kind || !productsFitKind(kind, chosen)) return { problem: 'products_missing' };
  let products: SendProducts | undefined;
  for (const id of campaign.whatsappConfigIds) {
    const here = await resolveCampaignProducts(tx, accountId, id, chosen);
    if (!here || (products && products.catalogId !== here.catalogId)) return { problem: 'products_unavailable' };
    products = here;
  }
  return products ? { products } : { problem: 'products_unavailable' };
}

/** The same for a stored campaign, so Resume says why instead of pausing again at once; null when nothing is wrong. */
export async function campaignProductsProblem(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<CampaignProductsProblem | null> {
  const [row] = await tx.$queryRaw<{ template_name: string; template_language: string | null; template_variables: Record<string, unknown> | null; whatsapp_config_id: string | null }[]>`
    SELECT template_name, template_language, template_variables, whatsapp_config_id::text AS whatsapp_config_id FROM broadcasts
    WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`;
  if (!row) return null;
  const versions = await tx.$queryRaw<{ template_name: string; template_language: string | null }[]>`
    SELECT v.template_name, v.template_language FROM broadcast_variants v
    WHERE v.account_id=${accountId}::uuid AND v.broadcast_id=${broadcastId}::uuid AND ${versionStillNeeded}`;
  const used = versions.length ? versions : [row];
  const templates = await tx.$queryRaw<{ name: string; language: string | null; template_kind: string }[]>`
    SELECT name, language, template_kind FROM message_templates
    WHERE account_id=${accountId}::uuid AND name=ANY(${used.map((u) => u.template_name)}::text[])`;
  const numbers = await numbersInUse(tx, accountId, broadcastId, ['pending', 'held']);
  return (await campaignProductsNow(tx, accountId, {
    // The same copy the sender takes (resolveTemplateRow).
    kinds: used.map((u) => pickTemplateRow(templates.filter((t) => t.name === u.template_name), u.template_language)?.template_kind),
    products: storedCampaignSendExtras(row.template_variables?.[CAMPAIGN_SEND_EXTRAS_KEY]).products,
    whatsappConfigIds: numbers?.length ? numbers.map((n) => n.id) : [row.whatsapp_config_id],
  })).problem ?? null;
}
