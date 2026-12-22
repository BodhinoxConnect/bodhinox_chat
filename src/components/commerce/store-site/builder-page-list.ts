/** Every page of the builder with its name: the top bar's page menu, "Find" and the page board list the same ones. */
import { useTranslations } from "next-intl";
import { SHOP_PAGE_SLUGS } from "@/lib/commerce/shop-sections";
import { useBuilder } from "./builder-context";
import type { PreviewPage } from "./builder-pages";

export function usePageList(): { value: PreviewPage; label: string }[] {
  const t = useTranslations("Commerce.storeEditor");
  const tp = useTranslations("ShopPublic");
  const { doc } = useBuilder();
  return [
    { value: "home", label: tp("home") }, { value: "product", label: t("pageNames.product") }, { value: "catalogue", label: t("pageNames.catalogue") }, { value: "cart", label: tp("cart") },
    ...(["search", "account", "missing"] as const).map((value) => ({ value, label: t(`pageNames.${value}`) })),
    ...(doc.designs ?? []).map((d) => ({ value: `design:${d.id}` as const, label: d.name || t(d.page === "product" ? "designs.newProduct" : "designs.newList") })),
    ...(doc.customPages ?? []).map((p) => ({ value: `own:${p.id}` as const, label: p.title || t("newPageName") })),
    ...SHOP_PAGE_SLUGS.map((slug) => ({ value: slug, label: tp(`pages.${slug}`) })),
    { value: "track", label: t("pageNames.track") },
  ];
}
