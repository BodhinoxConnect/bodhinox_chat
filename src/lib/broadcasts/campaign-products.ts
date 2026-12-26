/**
 * The products of a product-template campaign (backlog 75), looked up in the catalogue linked to the campaign's own number and
 * in this workspace only: when the campaign is made, and again before each batch.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { storedCampaignSendExtras, CAMPAIGN_SEND_EXTRAS_KEY } from '@/lib/whatsapp/template-send-params';
import { campaignProductIds, type CampaignProducts, type SendProducts } from '@/lib/whatsapp/product-templates';

/** The products with the number's catalogue, or null when it has none, or one product is hidden or missing there. */
export async function resolveCampaignProducts(tx: TenantTransaction, accountId: string, whatsappConfigId: string | null | undefined,
  products: CampaignProducts): Promise<SendProducts | null> {
  if (!whatsappConfigId) return null;
  // The same catalogue the inbox sends products from (commerce/catalog-send prepare).
  const [catalog] = await tx.$queryRaw<{ id: string; catalog_id: string }[]>`
    SELECT id::text AS id, catalog_id FROM whatsapp_catalogs
    WHERE account_id=${accountId}::uuid AND whatsapp_config_id=${whatsappConfigId}::uuid
    ORDER BY created_at DESC LIMIT 1`;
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
