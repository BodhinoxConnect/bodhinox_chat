"use client";

/**
 * Online store → the theme in use: the shop drawn live on a desktop with a phone beside it, its name, whether
 * buyers can see the shop, when the look was last published and whether changes wait in the draft.
 */
import { useState } from "react";
import { useTranslations } from "next-intl";
import { Eye, History } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { MoreMenu } from "@/components/ui/page-header";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import type { ThemeEditorView } from "@/lib/commerce/shop-theme";
import { currentTheme } from "@/lib/commerce/shop-theme-library";
import { firstDevice, PreviewWindow, ScaledShop, useShopPreview, type PreviewDevice } from "./store-preview";

/** What a buyer who opens the link gets. */
export type ShopStatus = "live" | "hidden" | "password" | "coming_soon";
const DOT: Record<ShopStatus, string> = { live: "bg-emerald-600 dark:bg-emerald-400", hidden: "bg-muted-foreground", password: "bg-amber-500", coming_soon: "bg-amber-500" };

export function CurrentThemeCard({ view, status }: { view: ThemeEditorView; status: ShopStatus }) {
  const t = useTranslations("Commerce.storeSite");
  const tl = useTranslations("Commerce.storeThemes");
  const { formatWith } = useWorkspaceTime();
  const [large, setLarge] = useState(false);
  const [device, setDevice] = useState<PreviewDevice>(firstDevice);
  const preview = useShopPreview(view);
  const theme = currentTheme(view.draft);
  const name = theme ? tl(`themes.${theme.id}.name` as never) : t("ownLook", { name: t(`templates.${view.draft.template}.name`) });

  return (
    <section id="template" aria-labelledby="current-theme" className="scroll-mt-4 overflow-hidden rounded-group border border-separator bg-grouped-surface">
      <div className="relative overflow-hidden bg-muted px-[5%] pt-[4%]">
        <ScaledShop device="desktop" className="aspect-[16/9] w-[88%] rounded-t-lg border border-b-0 shadow-sm">{() => preview.draw(view.draft, { small: true })}</ScaledShop>
        {/* The top of the app's iPhone (flows/phone-frame), its metal edge, bezel and corners measured from its width. */}
        <div className="@container absolute bottom-0 right-[5%] w-[19%]">
          <div className="rounded-t-[17.8cqw] bg-linear-to-br from-[#b9b9be] via-[#6e6e73] to-[#a1a1a6] px-[0.9cqw] pt-[0.9cqw] shadow-lg">
            <div className="rounded-t-[16.9cqw] bg-black px-[2.5cqw] pt-[2.5cqw]">
              <ScaledShop device="phone" className="aspect-[9/16] rounded-t-[14.4cqw]">{() => preview.draw(view.draft, { small: true })}</ScaledShop>
            </div>
          </div>
        </div>
      </div>
      <div className="flex items-start gap-4 border-t border-separator px-4 py-4 sm:px-6">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <h2 id="current-theme" className="text-base font-semibold"><span className="sr-only">{t("currentTheme")}: </span>{name}</h2>
            <Badge variant="outline" title={t(`statusHint.${status}`)}><span className={`size-1.5 rounded-full ${DOT[status]}`} aria-hidden />{t(`status.${status}`)}</Badge>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {view.publishedAt ? t("lastPublished", { date: formatWith(view.publishedAt, { dateStyle: "medium", timeStyle: "short" }) }) : t("neverPublished")}
          </p>
          {view.hasDraft && <p className="mt-1 text-sm text-foreground">{t("draftWaiting")}</p>}
        </div>
        <MoreMenu actions={[
          { label: t("previewLarge"), icon: Eye, onSelect: () => setLarge(true) },
          { label: t("history"), icon: History, href: "/commerce/store/editor?workspace=history" },
        ]} />
      </div>

      <Dialog open={large} onOpenChange={setLarge}>
        <DialogContent className="flex h-[calc(100dvh-1.5rem)] max-w-[calc(100%-1.5rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(1400px,calc(100%-3rem))]">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-separator py-3 pl-4 pr-12 sm:pl-5">
            <div className="min-w-0 flex-1 basis-40">
              <DialogTitle>{name}</DialogTitle>
              <DialogDescription className="sr-only">{tl("previewOf", { name })}</DialogDescription>
            </div>
            <SegmentedControl aria-label={tl("device")} value={device} onValueChange={setDevice}
              options={[{ value: "desktop", label: tl("desktop") }, { value: "phone", label: tl("phone") }]} />
          </div>
          <PreviewWindow device={device} label={tl("previewOf", { name })}>{preview.draw(view.draft)}</PreviewWindow>
        </DialogContent>
      </Dialog>
    </section>
  );
}
