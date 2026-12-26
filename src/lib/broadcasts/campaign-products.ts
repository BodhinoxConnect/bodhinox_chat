/**
 * The products of a product-template campaign (backlog 75), looked up in the catalogue linked to the campaign's own number and
 * in this workspace only: when the campaign is made, and again before each batch.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { listProducts, type ProductPublic } from '@/lib/commerce/catalog';
import { storedCampaignSendExtras, CAMPAIGN_SEND_EXTRAS_KEY } from '@/lib/whatsapp/template-send-params';
import { campaignProductIds, type CampaignProducts, type SendProducts } from '@/lib/whatsapp/product-templates';
import { campaignNumberId } from './api-campaign';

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

export async function listCampaignProducts(tx: TenantTransaction, accountId: string, input: { whatsappConfigId: string | null; q: string }):
  Promise<CampaignProductChoice[]> {
  const catalog = await numberCatalog(tx, accountId, await campaignNumberId(tx, accountId, input.whatsappConfigId, {}));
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

/** Whether a stored campaign has products that cannot be sent now, so Resume says so instead of pausing again at once. */
export async function campaignProductsUnavailable(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ template_variables: Record<string, unknown> | null; whatsapp_config_id: string | null }[]>`
    SELECT template_variables, whatsapp_config_id::text AS whatsapp_config_id FROM broadcasts
    WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`;
  const products = storedCampaignSendExtras(row?.template_variables?.[CAMPAIGN_SEND_EXTRAS_KEY]).products;
  return !!products && !(await resolveCampaignProducts(tx, accountId, row.whatsapp_config_id, products));
}
