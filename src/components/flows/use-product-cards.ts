"use client";

/**
 * Backlog 304: what an Instagram flow's "Send a product" steps show in the phone previews. The card is made from the shop's product when it
 * is sent, so its name, price and picture are read from the shop here; until they are, or when the shop has no such product, the SKU stands in.
 */

import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";

import { fetchShopProduct, fetchShopProducts } from "@/components/commerce/catalogue-admin/catalogue-api";
import { formatMoney } from "@/lib/format/money";
import type { PreviewOptions, PreviewProduct } from "@/lib/flows/preview";
import type { BuilderNode } from "./shared";

/** The published product that has this SKU, or null. */
export async function loadPreviewProduct(sku: string): Promise<PreviewProduct | null> {
  const page = await fetchShopProducts({ q: sku, status: "published", limit: 50 });
  const hit = page.ok ? page.data.products.find((p) => p.sku === sku) ?? page.data.products[0] : undefined;
  const found = hit ? await fetchShopProduct(hit.id) : null;
  const variant = found?.ok ? found.data.variants.find((v) => v.sku === sku) : undefined;
  if (!found?.ok || !variant) return null;
  return { title: found.data.name, hasImage: found.data.images.length > 0,
    ...(variant.price_minor !== null && found.data.currency ? { subtitle: formatMoney(variant.price_minor, found.data.currency) } : {}) };
}

/** PreviewOptions.productCard for these steps; undefined for a flow that sends WhatsApp's product message. */
export function useProductCards(nodes: readonly BuilderNode[], scope: string | null | undefined): PreviewOptions["productCard"] {
  const t = useTranslations("Commerce.catalog.flowStep");
  const [products, setProducts] = useState<Record<string, PreviewProduct | null>>({});
  const skus = scope === "instagram"
    ? JSON.stringify([...new Set(nodes.flatMap((n) => (n.node_type === "send_product" && typeof n.config.product_retailer_id === "string" && n.config.product_retailer_id.trim() ? [n.config.product_retailer_id.trim()] : [])))])
    : "[]";
  useEffect(() => {
    let cancelled = false;
    for (const sku of JSON.parse(skus) as string[]) {
      void loadPreviewProduct(sku).catch(() => null).then((product) => {
        if (!cancelled) setProducts((known) => ({ ...known, [sku]: product }));
      });
    }
    return () => { cancelled = true; };
  }, [skus]);
  return useMemo(() => (scope === "instagram"
    ? (sku: string) => ({ ...(products[sku] ?? { title: sku, hasImage: false }), button: t("viewProduct") }) : undefined), [scope, products, t]);
}
