"use client";

/**
 * "Asked about this product" (v3.0-h): the catalogue product above a customer
 * message sent with "Message business" on that product. Loaded once per
 * message; nothing is shown while loading, on an error, or while
 * PRODUCT_INQUIRY_ENABLED is off (the route answers 404).
 */

import { useEffect, useState } from "react";
import { ShoppingBag } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";

import { authFetch } from "@/lib/auth/client";
import { productPrice } from "./product-picker";

interface InquiryProductView {
  id: string;
  name: string;
  price_minor: number | null;
  currency: string | null;
  image_url: string | null;
}
type Answer = { product: InquiryProductView | null } | null;

const cache = new Map<string, Promise<Answer>>();

function load(messageId: string): Promise<Answer> {
  const known = cache.get(messageId);
  if (known) return known;
  const pending = authFetch(`/api/inbox/messages/${encodeURIComponent(messageId)}/product`)
    .then(async (res): Promise<Answer> => {
      if (res.status === 200) return (await res.json()) as Answer;
      // Only 400 and 404 are final; after anything else (a deploy, a short outage) a later mount tries again.
      if (res.status !== 400 && res.status !== 404) cache.delete(messageId);
      return null;
    })
    .catch(() => {
      cache.delete(messageId);
      return null;
    });
  cache.set(messageId, pending);
  return pending;
}

export function ProductInquiryCard({ messageId }: { messageId: string }) {
  const t = useTranslations("Inbox.productInquiry");
  const locale = useLocale();
  const [loaded, setLoaded] = useState<{ messageId: string; answer: Answer } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void load(messageId).then((answer) => {
      if (!cancelled) setLoaded({ messageId, answer });
    });
    return () => {
      cancelled = true;
    };
  }, [messageId]);

  const answer = loaded?.messageId === messageId ? loaded.answer : null;
  if (!answer) return null;
  const { product } = answer;
  const price = product ? productPrice(product, locale) : null;

  return (
    <div data-product-inquiry className="bg-background/60 max-w-full space-y-1.5 rounded-xl p-2">
      <span className="text-muted-foreground flex items-center gap-1 text-[11px] font-medium">
        <ShoppingBag className="size-3 shrink-0" aria-hidden />
        {t("label")}
      </span>
      {product ? (
        <div className="flex items-center gap-2">
          {product.image_url ? (
            // eslint-disable-next-line @next/next/no-img-element -- catalogue images are on Meta's CDN, not optimisable here
            <img src={product.image_url} alt="" className="size-9 shrink-0 rounded-lg object-cover" loading="lazy" referrerPolicy="no-referrer" />
          ) : (
            <span className="bg-muted size-9 shrink-0 rounded-lg" aria-hidden />
          )}
          <span className="min-w-0 flex-1">
            <span className="text-foreground block truncate text-[13px] font-medium">{product.name}</span>
            {price && <span className="text-muted-foreground block truncate text-[12px]">{price}</span>}
          </span>
        </div>
      ) : (
        <span className="text-muted-foreground block text-[12px] italic">{t("notFound")}</span>
      )}
    </div>
  );
}
