"use client";

/**
 * How the product looks when it is sent in a WhatsApp chat: the shared campaign
 * PhoneFrame around a product bubble (first photo, name, price, description
 * and the View button). Drawn from the unsaved form, so it changes as staff type.
 */
import { ImageIcon } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";

import { useAuth } from "@/hooks/use-auth";
import { PhoneFrame } from "@/components/broadcasts/broadcast-display";
import { moneyInput, priceRange } from "./catalogue-format";
import type { ProductFormState } from "./product-form-state";

export function ProductMessagePreview({ form, currency }: { form: ProductFormState; currency: string | null }) {
  const t = useTranslations("Commerce.catalogue.form");
  const tWho = useTranslations("Campaigns.message");
  const locale = useLocale();
  const { account } = useAuth();

  const prices = form.rows.map((r) => moneyInput(r.price, currency)).filter((n): n is number => typeof n === "number");
  const price = prices.length ? priceRange(Math.min(...prices), Math.max(...prices), currency, locale) : null;
  const single = form.rows.length === 1 ? form.rows[0] : null;
  const was = single ? moneyInput(single.compareAt, currency) : null;
  const wasText = typeof was === "number" && prices.length === 1 && was > prices[0] ? priceRange(was, null, currency, locale) : null;
  const photo = form.images[0]?.display ?? null;

  return (
    <PhoneFrame who={account?.name || tWho("yourBusiness")}>
      <div className="w-full max-w-[94%] self-start overflow-hidden rounded-[4px_14px_14px_14px] bg-card text-[13px] text-foreground shadow-sm">
        <div className="flex aspect-square w-full items-center justify-center bg-muted/60">
          {photo ? (
            // eslint-disable-next-line @next/next/no-img-element -- a staff-chosen photo of any host, as the photo grid shows it
            <img src={photo} alt="" className="size-full object-cover" referrerPolicy="no-referrer" />
          ) : (
            <ImageIcon className="size-8 text-muted-foreground" aria-hidden />
          )}
        </div>
        <div className="space-y-0.5 px-2.5 pt-2 pb-1.5">
          <p className="line-clamp-2 font-semibold [overflow-wrap:anywhere]">
            {form.name.trim() || <span className="text-muted-foreground">{t("previewName")}</span>}
          </p>
          {price && (
            <p className="flex flex-wrap items-baseline gap-1.5">
              <span className="font-medium">{price}</span>
              {wasText && <s className="text-[11px] text-muted-foreground">{wasText}</s>}
            </p>
          )}
          {form.description.trim() && (
            <p className="line-clamp-3 text-xs whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{form.description.trim()}</p>
          )}
          <time className="block text-end text-[10px] text-muted-foreground">10:24</time>
        </div>
        <div className="border-t border-border py-2 text-center text-[13px] font-medium text-primary">{t("previewView")}</div>
      </div>
    </PhoneFrame>
  );
}
