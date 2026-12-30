"use client";

/**
 * Searchable list of mirrored catalogue products, used by the inbox "Send
 * product" dialog and the flow catalogue steps. Selection is by the caller's
 * key (products.id in the inbox, retailer_id in flows).
 */

import { useEffect, useState } from "react";
import { Check, Loader2, Search } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";

import { Input } from "@/components/ui/input";
import { formatMoney } from "@/lib/format/money";
import { cn } from "@/lib/utils";
import { fetchProducts, type ProductPublic } from "./catalog-api";

/** What a row shows; a caller with its own `load` needs to answer no more. */
type PickerProduct = Pick<ProductPublic, "id" | "retailer_id" | "name" | "price_minor" | "currency" | "image_url">;
type Load<P> = (filter: { q: string; whatsappConfigId?: string; conversationId?: string; limit: number }) => Promise<{ products: P[] }>;

/** The price as the customer sees it, or null when the catalogue has none. */
export function productPrice(product: Pick<ProductPublic, "price_minor" | "currency">, locale: string): string | null {
  if (product.price_minor === null || !product.currency) return null;
  return formatMoney(product.price_minor, product.currency, { locale });
}

export function ProductPicker<P extends PickerProduct = ProductPublic>({
  selected,
  keyOf,
  onToggle,
  whatsappConfigId,
  conversationId,
  disabled,
  className,
  load = fetchProducts as unknown as Load<P>,
}: {
  /** Keys (see keyOf) of the products currently chosen. */
  selected: string[];
  keyOf: (product: P) => string;
  onToggle: (product: P) => void;
  /** Only the catalogue linked to this number. */
  whatsappConfigId?: string;
  /** Only the catalogue of the number this conversation sends from. */
  conversationId?: string;
  disabled?: boolean;
  className?: string;
  /** Where the products come from (a function that stays the same between renders); the shop's list by default. */
  load?: Load<P>;
}) {
  const t = useTranslations("Commerce.catalog.picker");
  const locale = useLocale();
  const [q, setQ] = useState("");
  const [products, setProducts] = useState<P[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      load({ q, whatsappConfigId, conversationId, limit: 50 })
        .then((page) => {
          if (cancelled) return;
          setProducts(page.products);
          setFailed(false);
        })
        .catch(() => {
          if (cancelled) return;
          setProducts([]);
          setFailed(true);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [load, q, whatsappConfigId, conversationId]);

  return (
    <div className={cn("space-y-2", className)}>
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t("search")}
          aria-label={t("search")}
          className="bg-muted/60 h-9 rounded-xl border-transparent pl-9 text-[13px]"
        />
      </div>
      <div className="bg-card ring-border/60 max-h-64 overflow-y-auto overscroll-contain rounded-xl p-1 ring-1" role="listbox" aria-multiselectable="true" aria-label={t("label")}>
        {products === null ? (
          <div className="flex items-center justify-center p-4">
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-label={t("loading")} />
          </div>
        ) : products.length === 0 ? (
          <p className="p-3 text-xs text-muted-foreground">{failed ? t("loadError") : q ? t("noMatches") : t("empty")}</p>
        ) : (
          products.map((product) => {
            const key = keyOf(product);
            const isSelected = selected.includes(key);
            const price = productPrice(product, locale);
            return (
              <button
                key={product.id}
                type="button"
                role="option"
                aria-selected={isSelected}
                disabled={disabled && !isSelected}
                onClick={() => onToggle(product)}
                className={cn(
                  "flex w-full items-center gap-3 rounded-lg px-2 py-1.5 text-left transition-colors duration-100 outline-none hover:bg-muted focus-visible:bg-muted disabled:cursor-not-allowed disabled:opacity-50",
                  isSelected && "bg-primary/10 hover:bg-primary/15",
                )}
              >
                {product.image_url ? (
                  // eslint-disable-next-line @next/next/no-img-element -- catalogue images are on Meta's CDN, not optimisable here
                  <img src={product.image_url} alt="" className="size-9 shrink-0 rounded-lg object-cover" loading="lazy" referrerPolicy="no-referrer" />
                ) : (
                  <span className="size-9 shrink-0 rounded-lg bg-muted" aria-hidden />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-[13px] leading-[18px] font-medium text-foreground">{product.name}</span>
                  <span className="block break-words text-[12px] leading-4 text-muted-foreground">
                    {[price, product.retailer_id].filter(Boolean).join(" · ")}
                  </span>
                </span>
                <span className={cn("grid size-5 shrink-0 place-items-center rounded-full", isSelected ? "bg-primary text-primary-foreground" : "ring-1 ring-border")} aria-hidden>
                  {isSelected && <Check className="size-3" strokeWidth={3} />}
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
