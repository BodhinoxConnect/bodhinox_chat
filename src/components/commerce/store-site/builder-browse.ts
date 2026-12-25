/** Browse mode: which page of the builder a link on the canvas leads to. Pure. */
import { isPageSlug, type ShopDocument } from "@/lib/commerce/shop-sections";
import type { PreviewPage } from "./builder-pages";

interface Known { id: string; slug?: string | null }
export interface BrowseShop { handle: string; products: Known[]; categories: Known[]; tree: Known[]; collections: Known[] }
/** `product` and `list` are what the page is shown with (builder-pages.ts `Chosen`). `anchor`: the place on it. */
export interface BrowseTarget { page: PreviewPage | null; product?: string; list?: string; anchor?: string }

const bySlug = (list: Known[], value: string) => list.find((one) => one.slug === value || one.id === value);

/** Null for a link that leads out of the shop or to a page the builder does not have. `page` null: a place on the page that is shown. */
export function browseTarget(href: string, shop: BrowseShop, doc: ShopDocument): BrowseTarget | null {
  const [address, anchor] = href.split("#");
  if (!address) return anchor ? { page: null, anchor } : null;
  const path = address.split("?")[0], base = `/s/${shop.handle}`;
  if (path !== base && !path.startsWith(`${base}/`)) return null;
  const [first, second, ...more] = path.slice(base.length + 1).split("/").map((part) => { try { return decodeURIComponent(part); } catch { return part; } });
  const to = (page: PreviewPage, rest?: Omit<BrowseTarget, "page" | "anchor">): BrowseTarget => ({ page, ...rest, ...(anchor && { anchor }) });
  if (more.length) return null;
  if (!first) return to("home");
  if (!second) {
    if (first === "all") return to("catalogue", { list: "all" });
    return first === "cart" || first === "search" || first === "account" ? to(first) : null;
  }
  if (first === "p") { const found = bySlug(shop.products, second); return to("product", found && { product: found.id }); }
  if (first === "c") { const found = bySlug(shop.categories, second) ?? bySlug(shop.tree, second); return to("catalogue", found && { list: `c:${found.id}` }); }
  if (first === "collections") { const found = bySlug(shop.collections, second); return to("catalogue", found && { list: `l:${found.id}` }); }
  if (first !== "pages") return null;
  if (isPageSlug(second)) return to(second);
  const own = doc.customPages?.find((page) => page.slug === second);
  return own ? to(`own:${own.id}`) : null;
}
