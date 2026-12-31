"use client";

/** Backlog 302: the link page's gallery in its settings card: pictures and MP4 videos from the media library, their order and captions. The server checks them again. */
import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Film, Plus, Trash2 } from "lucide-react";
import { SortableList } from "@/components/commerce/catalogue-admin/sortable-list";
import { MediaPicker, type PickedMedia } from "@/components/inbox/media-library/media-picker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { LinkPageGalleryItem } from "@/lib/commerce/link-page";
import { galleryKind, LINK_PAGE_LIMITS } from "@/lib/commerce/link-page-limits";

/** What the server refused in the last save: a file that is no longer in the library, or a caption. */
export interface GalleryRefusal { id: string; part: "id" | "alt" }

/** The gallery with the picked file at its end, or the text that says why not. */
export function addToGallery(items: LinkPageGalleryItem[], media: PickedMedia): LinkPageGalleryItem[] | "galleryType" | "galleryTwice" | "galleryVideosFull" {
  const kind = galleryKind(media.content_type);
  if (!kind) return "galleryType";
  if (items.some((i) => i.id === media.id)) return "galleryTwice";
  if (kind === "video" && items.filter((i) => i.kind === "video").length >= LINK_PAGE_LIMITS.galleryVideos) return "galleryVideosFull";
  return [...items, { id: media.id, alt: null, kind, filename: media.filename, url: media.url }];
}

export function LinkPageGalleryFields({ items, refused, canEdit, onChange }: {
  items: LinkPageGalleryItem[]; refused?: GalleryRefusal | null; canEdit: boolean; onChange: (items: LinkPageGalleryItem[]) => void;
}) {
  const t = useTranslations("Commerce.settings.marketing.linkPage");
  const tFiles = useTranslations("SettingsRedesign.quickReplies");
  const [picking, setPicking] = useState(false);
  const add = useRef<HTMLButtonElement>(null);
  const limits = { max: LINK_PAGE_LIMITS.gallery, videos: LINK_PAGE_LIMITS.galleryVideos };
  const pick = (media: PickedMedia) => {
    const next = addToGallery(items, media);
    if (typeof next === "string") toast.error(t(next, limits)); else onChange(next);
  };
  const remove = (id: string) => {
    onChange(items.filter((i) => i.id !== id));
    // The pressed button is gone: keep the keyboard here. A full list had "Add" turned off until the next paint.
    requestAnimationFrame(() => add.current?.focus());
  };
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium">{t("gallery")}</h3>
      <p className="text-xs text-muted-foreground">{t("galleryHint", limits)}</p>
      {items.length > 0 && (
        <SortableList listId="link-page-gallery" className="divide-y divide-separator rounded-2xl border border-border bg-card" items={items} nameOf={(i) => i.filename} disabled={!canEdit}
          onReorder={(ids) => onChange(ids.map((id) => items.find((i) => i.id === id)!))}
          row={(item) => (
            <>
              {item.kind === "image"
                // eslint-disable-next-line @next/next/no-img-element -- the workspace's own library file
                ? <img src={item.url} alt="" loading="lazy" className="size-11 shrink-0 rounded-lg object-cover" />
                : <span className="flex size-11 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground" aria-hidden><Film className="size-5" /></span>}
              <span className="min-w-0 flex-1 truncate text-sm">{item.filename}</span>
              {canEdit && <Button type="button" variant="ghost" size="icon-sm" aria-label={t("galleryRemove", { name: item.filename })} onClick={() => remove(item.id)}><Trash2 className="size-4" aria-hidden /></Button>}
            </>
          )}
          // Under the row, so a phone has the whole width for it.
          after={(item) => (
            <div className="space-y-1 px-2 pb-3">
              <Input aria-label={t("galleryAlt", { name: item.filename })} placeholder={t("galleryCaption")} maxLength={LINK_PAGE_LIMITS.galleryAlt} disabled={!canEdit}
                aria-invalid={refused?.id === item.id && refused.part === "alt"} value={item.alt ?? ""} onChange={(e) => onChange(items.map((i) => (i.id === item.id ? { ...i, alt: e.target.value || null } : i)))} />
              {refused?.id === item.id && refused.part === "id" && <p role="alert" className="text-xs text-red-700">{tFiles("filesChanged")}</p>}
            </div>
          )} />
      )}
      {canEdit && (
        <Button ref={add} type="button" variant="outline" size="sm" disabled={items.length >= LINK_PAGE_LIMITS.gallery} onClick={() => setPicking(true)}><Plus className="size-4" />{t("galleryAdd")}</Button>
      )}
      <MediaPicker open={picking} onOpenChange={setPicking} onPick={pick} />
    </div>
  );
}
