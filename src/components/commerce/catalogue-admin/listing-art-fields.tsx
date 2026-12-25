"use client";

/**
 * The picture and search listing of a category or a collection. The dialog
 * owns the values; the server checks them again.
 */
import { useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { MediaPicker } from "@/components/inbox/media-library/media-picker";
import { SEO_DESCRIPTION_MAX, SEO_TITLE_MAX } from "./search-listing-fields";

export interface ListingArtValues { image: string; imageUrl: string; seoTitle: string; seoDescription: string }

export const listingArtValues = (p: { image?: string | null; image_url?: string | null; seo_title?: string | null; seo_description?: string | null } | null): ListingArtValues => ({
  image: p?.image ?? "", imageUrl: p?.image_url ?? "", seoTitle: p?.seo_title ?? "", seoDescription: p?.seo_description ?? "",
});

export const listingArtBody = (v: ListingArtValues) => ({
  image: v.image || null, seo_title: v.seoTitle.trim() || null, seo_description: v.seoDescription.trim() || null,
});

export function ListingArtFields({ value, onChange, readOnly, idPrefix }: {
  value: ListingArtValues; onChange: (next: ListingArtValues) => void; readOnly: boolean; idPrefix: string;
}) {
  const t = useTranslations("Commerce.catalogue.art");
  const ts = useTranslations("Commerce.catalogue.editor.searchListing");
  const [picking, setPicking] = useState(false);
  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <Label>{t("picture")}</Label>
        <div className="flex flex-wrap items-center gap-2">
          {value.imageUrl
            // eslint-disable-next-line @next/next/no-img-element -- seller-provided https or library images
            ? <img src={value.imageUrl} alt="" className="size-20 rounded-lg border border-border object-cover" referrerPolicy="no-referrer" />
            : <span className="text-sm text-muted-foreground">{t("noPicture")}</span>}
          {!readOnly && <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => setPicking(true)}>{t("choose")}</Button>}
          {!readOnly && value.image && (
            <Button type="button" size="sm" variant="ghost" className="min-h-11 sm:min-h-8" onClick={() => onChange({ ...value, image: "", imageUrl: "" })}>{t("remove")}</Button>
          )}
        </div>
        <MediaPicker open={picking} onOpenChange={setPicking} initialKind="image" onPick={(media) => {
          if (media.kind !== "image") { toast.error(t("imageOnly")); return; }
          onChange({ ...value, image: `media:${media.id}`, imageUrl: media.url });
        }} />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${idPrefix}-seo-title`}>{ts("seoTitle")}</Label>
        <Input id={`${idPrefix}-seo-title`} value={value.seoTitle} maxLength={SEO_TITLE_MAX} readOnly={readOnly} onChange={(e) => onChange({ ...value, seoTitle: e.target.value })} />
        {value.seoTitle && <p className="text-xs text-muted-foreground">{ts("count", { count: value.seoTitle.trim().length, max: SEO_TITLE_MAX })}</p>}
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${idPrefix}-seo-desc`}>{ts("seoDescription")}</Label>
        <Textarea id={`${idPrefix}-seo-desc`} rows={3} value={value.seoDescription} maxLength={SEO_DESCRIPTION_MAX} readOnly={readOnly}
          onChange={(e) => onChange({ ...value, seoDescription: e.target.value })} />
        {value.seoDescription && <p className="text-xs text-muted-foreground">{ts("count", { count: value.seoDescription.trim().length, max: SEO_DESCRIPTION_MAX })}</p>}
      </div>
    </div>
  );
}
