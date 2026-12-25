"use client";

/**
 * The theme library: every theme drawn live with the shop's own name, products and pictures (our samples where
 * it has none yet), a filter by kind of shop, and a large preview on desktop and phone. "Use theme" hands back
 * the draft with that theme's look; the caller keeps or saves it. Nothing here changes the live shop.
 */
import { useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ChoiceList, ChoiceRow } from "@/components/ui/choice-list";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { SegmentedControl } from "@/components/ui/segmented-control";
import type { ThemeEditorView } from "@/lib/commerce/shop-theme";
import { defaultSections, type ShopDocument } from "@/lib/commerce/shop-sections";
import { applyTheme, currentTheme, SHOP_THEME_INDUSTRIES, SHOP_THEMES, type ShopThemeIndustry, type ShopThemePreset, type ShopThemeT } from "@/lib/commerce/shop-theme-library";
import { cn } from "@/lib/utils";
import { firstDevice, PreviewWindow, ScaledShop, useShopPreview, type PreviewDevice } from "./store-preview";

interface GalleryProps {
  view: ThemeEditorView;
  /** The draft the theme is put on. */
  doc: ShopDocument;
  canEdit: boolean;
  onUse: (doc: ShopDocument) => void;
  /** Names only, without each theme's description. */
  compact?: boolean;
}

export function ThemeGallery({ view, doc, canEdit, onUse, compact = false }: GalleryProps) {
  const t = useTranslations("Commerce.storeThemes");
  const tt = t as unknown as ShopThemeT;
  const [kind, setKind] = useState<ShopThemeIndustry | "all">("all");
  const [picked, setPicked] = useState<ShopThemePreset | null>(null);
  const preview = useShopPreview(view);
  const inUse = useMemo(() => currentTheme(doc)?.id, [doc]);
  // The first sections are enough for a small picture, and keep twelve of them light.
  const looks = useMemo(() => SHOP_THEMES.map((preset) => {
    const themed = applyTheme(doc, preset, { starter: true, t: tt });
    return { preset, themed, first: themed.sections.slice(0, 3) };
  }), [doc, tt]);
  const shown = looks.filter(({ preset }) => kind === "all" || preset.industry === kind);

  return (
    <div className="@container space-y-4">
      <SegmentedControl aria-label={t("filter")} value={kind} onValueChange={setKind}
        options={(["all", ...SHOP_THEME_INDUSTRIES] as const).map((value) => ({ value, label: t(`industries.${value}`) }))} />
      <ul className="grid gap-x-5 gap-y-6 @md:grid-cols-2 @3xl:grid-cols-3">
        {shown.map(({ preset, themed, first }) => {
          const name = t(`themes.${preset.id}.name` as never);
          const current = preset.id === inUse;
          return (
            <li key={preset.id} className="group relative">
              <ScaledShop device="desktop" className={cn("aspect-[16/11] rounded-xl border transition-colors group-hover:border-foreground/30", current && "border-primary")}>
                {() => preview.draw(themed, { samples: preset, sections: first, small: true })}
              </ScaledShop>
              <span className="mt-2.5 flex items-center gap-2 px-0.5">
                <span className="text-sm font-semibold text-foreground">{name}</span>
                {current
                  ? <span className="inline-flex items-center gap-1 text-xs font-medium text-primary"><Check className="size-3.5" aria-hidden />{t("inUse")}</span>
                  : <span className="text-xs text-muted-foreground">{t(`industries.${preset.industry}`)}</span>}
                <span className="ml-auto flex -space-x-1" aria-hidden>
                  {(["primary", "accent", "background"] as const).map((key) => (
                    <span key={key} className="size-4 rounded-full ring-1 ring-black/15 dark:ring-white/25" style={{ background: preset.theme.colors[key] }} />
                  ))}
                </span>
              </span>
              {!compact && <span className="mt-0.5 block px-0.5 text-xs text-muted-foreground">{t(`themes.${preset.id}.description` as never)}</span>}
              {/* Over the tile, not around it: the picture inside has buttons of its own. */}
              <button type="button" onClick={() => setPicked(preset)} aria-label={t("open", { name })} aria-current={current ? "true" : undefined}
                className="absolute inset-0 rounded-xl" />
            </li>
          );
        })}
      </ul>

      <Dialog open={picked !== null} onOpenChange={(open) => { if (!open) setPicked(null); }}>
        <DialogContent className="flex h-[calc(100dvh-1.5rem)] max-w-[calc(100%-1.5rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(1400px,calc(100%-3rem))]">
          {picked && (
            <LargePreview key={picked.id} preset={picked} doc={doc} canEdit={canEdit} preview={preview}
              onClose={() => setPicked(null)} onUse={(next) => { setPicked(null); onUse(next); }} />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

type HomeChoice = "keep" | "starter";

function LargePreview({ preset, doc, canEdit, preview, onClose, onUse }: {
  preset: ShopThemePreset; doc: ShopDocument; canEdit: boolean; preview: ReturnType<typeof useShopPreview>;
  onClose: () => void; onUse: (doc: ShopDocument) => void;
}) {
  const t = useTranslations("Commerce.storeThemes");
  const tt = t as unknown as ShopThemeT;
  const name = t(`themes.${preset.id}.name` as never);
  const [device, setDevice] = useState<PreviewDevice>(firstDevice);
  // A shop that never touched its home page has nothing to keep.
  const [home, setHome] = useState<HomeChoice>(() => (JSON.stringify(doc.sections) === JSON.stringify(defaultSections()) ? "starter" : "keep"));
  const next = useMemo(() => applyTheme(doc, preset, { starter: home === "starter", t: tt }), [doc, preset, home, tt]);
  const shop = useMemo(() => preview.draw(next, { samples: preset }), [preview, next, preset]);

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-separator py-3 pl-4 pr-12 sm:pl-5">
        <div className="min-w-0 flex-1 basis-60">
          <DialogTitle>{name}</DialogTitle>
          <DialogDescription className="text-xs max-sm:sr-only">{t(`themes.${preset.id}.description` as never)}</DialogDescription>
        </div>
        <SegmentedControl aria-label={t("device")} value={device} onValueChange={setDevice}
          options={[{ value: "desktop", label: t("desktop") }, { value: "phone", label: t("phone") }]} />
      </div>
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <PreviewWindow device={device} label={t("previewOf", { name })}>{shop}</PreviewWindow>
        <div className="flex shrink-0 flex-col gap-4 border-t border-separator p-4 sm:p-5 lg:w-80 lg:border-l lg:border-t-0">
          <fieldset className="space-y-2" disabled={!canEdit}>
            <legend className="mb-2 text-sm font-semibold">{t("keepTitle")}</legend>
            <ChoiceList label={t("keepTitle")}>
              <ChoiceRow name="theme-home" value="keep" checked={home === "keep"} label={t("keepSections")} help={t("keepSectionsHint")}
                disabled={!canEdit} onChoose={() => setHome("keep")} />
              <ChoiceRow name="theme-home" value="starter" checked={home === "starter"} label={t("useStarter")} help={t("useStarterHint")}
                disabled={!canEdit} onChoose={() => setHome("starter")} />
            </ChoiceList>
          </fieldset>
          <p className="text-xs text-muted-foreground max-sm:hidden">{canEdit ? t("draftNote") : t("viewOnly")}{preview.usesSamples(doc) ? ` ${t("samplesNote")}` : ""}</p>
          <div className="mt-auto flex justify-end gap-2">
            <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" onClick={onClose}>{t("cancel")}</Button>
            <Button type="button" className="min-h-11 sm:min-h-9" disabled={!canEdit} onClick={() => onUse(next)}>{t("use")}</Button>
          </div>
        </div>
      </div>
    </>
  );
}
