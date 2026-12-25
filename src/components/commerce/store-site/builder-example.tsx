"use client";

/** Which product, category or collection the product page and the lists are shown with on the canvas. Kept for this visit only. */
import { useTranslations } from "next-intl";
import { OptionSelect } from "@/components/ui/option-select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { Package } from "lucide-react";
import { useBuilder } from "./builder-context";
import { ProductInput } from "./builder-fields";
import { mainPageOf, type Chosen } from "./builder-pages";

export function ExamplePicker({ chosen, onChange }: { chosen: Chosen; onChange: (chosen: Chosen) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const tp = useTranslations("ShopPublic");
  const { view, doc, page } = useBuilder();
  const kind = mainPageOf(doc, page);
  const { tree, collections, products } = view.preview;
  if (kind === "catalogue") {
    return (
      <OptionSelect fit className="max-w-44" aria-label={t("example.list")} value={chosen.list ?? ""} onValueChange={(list) => onChange({ ...chosen, list: list || null })}
        options={[
          { value: "", label: t("example.usualList") }, { value: "all", label: tp("allProducts") },
          ...tree.map((c) => ({ value: `c:${c.id}`, label: c.name || t("categoryPrefix"), group: t("designs.categories") })),
          ...collections.map((c) => ({ value: `l:${c.id}`, label: c.title, group: t("designs.collections") })),
        ]} />
    );
  }
  if (kind !== "product") return null;
  const name = products.find((p) => p.id === chosen.product)?.name;
  return (
    <Popover>
      <PopoverTrigger render={<Button type="button" variant="outline" className="max-w-44" aria-label={`${t("example.product")}: ${name ?? t("example.usualProduct")}`} />}>
        <Package /><span className="truncate">{name ?? t("example.usualProduct")}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 max-w-[calc(100vw-1rem)]">
        <p className="text-[13px] font-medium">{t("example.product")}</p>
        <ProductInput viewing none={t("example.usualProduct")} clear={t("example.usualProduct")} value={chosen.product} onChange={(product) => onChange({ ...chosen, product })} />
      </PopoverContent>
    </Popover>
  );
}
