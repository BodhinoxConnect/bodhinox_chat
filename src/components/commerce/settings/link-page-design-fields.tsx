"use client";

/** Backlog 297: how the link page's buttons look, and the MP4 from the media library that plays behind the page. The server checks the file again. */
import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Film, Trash2 } from "lucide-react";
import { MediaPicker, useFormatBytes } from "@/components/inbox/media-library/media-picker";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { OptionSelect } from "@/components/ui/option-select";
import type { LinkPageView } from "@/lib/commerce/link-page";
import { galleryKind, LINK_BUTTON_LOOKS, type LinkButtonLook } from "@/lib/commerce/link-page-limits";

type Design = NonNullable<LinkPageView["design"]>;

export function LinkPageDesignFields({ design, canEdit, onChange }: { design: Design; canEdit: boolean; onChange: (design: Design) => void }) {
  const t = useTranslations("Commerce.settings.marketing.linkPage.design");
  const [picking, setPicking] = useState(false);
  const choose = useRef<HTMLButtonElement>(null);
  const formatBytes = useFormatBytes();
  const { video } = design;
  return (
    <div className="space-y-3">
      <h3 className="text-sm font-medium">{t("title")}</h3>
      <div className="space-y-1">
        <Label htmlFor="lp-buttons">{t("buttons")}</Label>
        <OptionSelect id="lp-buttons" disabled={!canEdit} value={design.buttons ?? ""} onValueChange={(v) => onChange({ ...design, buttons: (v || null) as LinkButtonLook | null })}
          options={[{ value: "", label: t("looks.outline") }, ...LINK_BUTTON_LOOKS.map((look) => ({ value: look, label: t(`looks.${look}`) }))]} />
      </div>
      <div className="space-y-1">
        <p className="text-sm font-medium">{t("video")}</p>
        {video && <p className="flex min-w-0 items-center gap-2 text-sm"><Film className="size-4 shrink-0 text-muted-foreground" aria-hidden /><span className="truncate">{video.filename}</span></p>}
        {canEdit && (
          <div className="flex flex-wrap gap-2">
            <Button ref={choose} type="button" variant="outline" size="sm" aria-describedby="lp-video-hint" onClick={() => setPicking(true)}>{t(video ? "videoChange" : "videoChoose")}</Button>
            {video && <Button type="button" variant="ghost" size="sm" onClick={() => { onChange({ ...design, video: null, phones: false }); choose.current?.focus(); }}><Trash2 className="size-4" aria-hidden />{t("videoRemove")}</Button>}
          </div>
        )}
        <p id="lp-video-hint" className="text-xs text-muted-foreground">{t("videoHint")}</p>
        {video && (
          <div className="flex items-start gap-2 pt-2">
            <Checkbox id="lp-video-phones" checked={design.phones} disabled={!canEdit} aria-describedby="lp-video-phones-hint" onCheckedChange={(v) => onChange({ ...design, phones: v === true })} />
            <div className="space-y-1">
              <Label htmlFor="lp-video-phones" className="text-sm font-medium leading-snug">{t("phones")}</Label>
              <p id="lp-video-phones-hint" className="text-xs text-muted-foreground">{t("phonesHint", { size: formatBytes(video.bytes) })}</p>
            </div>
          </div>
        )}
      </div>
      <MediaPicker open={picking} onOpenChange={setPicking} initialKind="video" onPick={(media) => {
        if (galleryKind(media.content_type) !== "video") toast.error(t("videoType")); else onChange({ ...design, video: { id: media.id, filename: media.filename, bytes: media.byte_size } });
      }} />
    </div>
  );
}
