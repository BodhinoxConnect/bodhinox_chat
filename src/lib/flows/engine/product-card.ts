// Backlog 304: the "Send a product" step on Instagram. The card (picture, name, price, button to the product's page in the shop) is made
// from the product when it is sent. What a buyer could not open or buy now is refused before any intent with the code the
// WhatsApp step uses, so the step's Failed path or the end of the run is the same.
import type { IgGenericCard } from '@/lib/instagram/graph';
import { INSTAGRAM_LIMITS } from '@/lib/instagram/graph-limits';
import { PlanLimitError, requireFeature } from '@/lib/billing/entitlements';
import { CommerceSendError } from '@/lib/commerce/catalog-send';
import { shopBaseUrlTx } from '@/lib/commerce/shop-base-url';
import { visitorMayEnterTx } from '@/lib/commerce/shop-access';
import { loadProductRows, type ImageUrlStrategy } from '@/lib/commerce/shop-products';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { formatMoney } from '@/lib/format/money';
import { getT } from '@/lib/i18n/translate';
import { flowSend } from '../channel-send';
import { COMMERCE_NODE_LIMITS } from '../commerce-nodes';
import type { FlowNodeRow, FlowRunRow } from '../types';

const t = getT('Commerce.catalog.flowStep');

/** Instagram's cards take PNG and JPEG; another picture is left out rather than losing the whole card. Our own files are signed by flowSend. */
const cardPicture: ImageUrlStrategy = ({ url, bucket, object_key }) => {
  const name = object_key ?? (url && URL.canParse(url) ? new URL(url).pathname : '');
  if (!/\.(png|jpe?g)$/i.test(name)) return null;
  return bucket && object_key ? `/api/media/object?${new URLSearchParams({ bucket, key: object_key })}` : url;
};

const cut = (text: string, max: number): string => ([...text].length > max ? `${[...text].slice(0, max - 1).join('').trimEnd()}…` : text);

/** The card of the shop product that has this SKU, as a visitor without a password would find it now. */
export async function productCardTx(tx: TenantTransaction, accountId: string, sku: string, buttonText = ''): Promise<IgGenericCard> {
  const gone = () => new CommerceSendError('product_not_found');
  const [shop] = await tx.$queryRaw<{ handle: string; currency: string | null }[]>`
    SELECT s.handle, c.currency FROM shop_storefronts s LEFT JOIN commerce_settings c ON c.account_id=s.account_id
    WHERE s.account_id=${accountId}::uuid AND s.published`;
  if (!shop || !(await visitorMayEnterTx(tx, accountId))) throw gone();
  try {
    await requireFeature(tx, accountId, 'storefront');
  } catch (error) {
    if (error instanceof PlanLimitError) throw gone();
    throw error;
  }
  // A variant that was archived since still names its product.
  const [hit] = await tx.$queryRaw<{ product_id: string }[]>`
    SELECT product_id::text AS product_id FROM shop_variants WHERE account_id=${accountId}::uuid AND sku=${sku}`;
  const [product] = hit ? await loadProductRows(tx, accountId, { productId: hit.product_id, limit: 1 }, cardPicture) : [];
  const buyable = product?.variants.filter((v) => v.inStock) ?? [];
  if (!buyable.length) throw gone();
  const variant = buyable.find((v) => v.sku === sku) ?? buyable[0];
  const price = shop.currency ? formatMoney(variant.priceMinor, shop.currency) : '';
  const image = (variant.imageIndex === null ? undefined : product.images[variant.imageIndex]) ?? product.images[0];
  return {
    title: cut(product.name.trim(), INSTAGRAM_LIMITS.cardTitleChars),
    ...(price ? { subtitle: price } : {}),
    ...(image ? { imageUrl: image } : {}),
    buttons: [{ type: 'web_url', title: cut(buttonText.trim() || t('viewProduct'), COMMERCE_NODE_LIMITS.buttonText),
      url: `${await shopBaseUrlTx(tx, accountId, shop.handle)}/p/${product.slug ?? product.id}` }],
  };
}

/** Sends the step's card under the step's intent key. */
export async function sendProductCard(run: FlowRunRow, node: FlowNodeRow, intentKey: string): Promise<{ whatsappMessageId: string }> {
  const { product_retailer_id: sku, button_text: button } = node.config as { product_retailer_id?: unknown; button_text?: unknown };
  const card = await withTenant({ accountId: run.account_id, role: 'owner' },
    (tx) => productCardTx(tx, run.account_id, typeof sku === 'string' ? sku.trim() : '', typeof button === 'string' ? button : ''), getWorkerPrisma());
  const sent = await flowSend(run, intentKey, { kind: 'cards', args: { accountId: run.account_id, conversationId: run.conversation_id!, cards: [card] } });
  return { whatsappMessageId: sent.whatsapp_message_id };
}
