"use client";

/**
 * Change the price, compare-at price and tags of the chosen products at once: fill in what changes, preview every line, then save.
 * The server works the change out both times; any edit here throws the preview away.
 */
import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { OptionSelect } from "@/components/ui/option-select";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { BulkEditResult } from "@/lib/commerce/catalogue/bulk-edit";
import type { BulkPriceRule } from "@/lib/commerce/catalogue/bulk-price-rules";
import { formatMoney } from "@/lib/format/money";
import { bulkEditProducts, type BulkEditBody } from "./catalogue-api";
import { useCatalogueError } from "./catalogue-admin";
import { moneyInput, percentToBps } from "./catalogue-format";

const PRICE = ["keep", "set", "raisePercent", "lowerPercent", "raiseAmount", "lowerAmount"] as const;
const COMPARE = ["keep", "set", "old", "clear"] as const;
const ROUND = ["none", "whole", "nine"] as const;
const EMPTY = { price: "keep" as (typeof PRICE)[number], priceValue: "", round: "none" as BulkPriceRule["round"],
  compare: "keep" as (typeof COMPARE)[number], compareValue: "", add: "", remove: "" };
const words = (text: string) => text.split(",").map((x) => x.trim()).filter(Boolean);

/** The request these fields make, or null while something is missing or unreadable. */
export function bulkEditBody(f: typeof EMPTY, currency: string | null, ids: string[]): Omit<BulkEditBody, "preview"> | null {
  const body: Omit<BulkEditBody, "preview"> = { ids };
  if (f.price !== "keep") {
    const percent = f.price === "raisePercent" || f.price === "lowerPercent";
    const value = percent ? percentToBps(f.priceValue) : moneyInput(f.priceValue, currency);
    if (!value) return null;
    body.price = { mode: f.price === "set" ? "set" : percent ? "percent" : "amount", value: f.price.startsWith("lower") ? -value : value, round: f.round };
  }
  if (f.compare === "set") {
    const value = moneyInput(f.compareValue, currency);
    if (value === null || value === undefined) return null;
    body.compare_at = { mode: "set", value };
  } else if (f.compare !== "keep") body.compare_at = f.compare === "old" ? { mode: "old" } : { mode: "set", value: null };
  if (words(f.add).length) body.tags_add = words(f.add);
  if (words(f.remove).length) body.tags_remove = words(f.remove);
  return body.price || body.compare_at || body.tags_add || body.tags_remove ? body : null;
}

export function BulkEditDialog({ open, onOpenChange, ids, currency, onDone }: {
  open: boolean; onOpenChange: (open: boolean) => void; ids: string[]; currency: string | null; onDone: () => void;
}) {
  const t = useTranslations("Commerce.catalogue.bulkEdit");
  const locale = useLocale();
  const errorText = useCatalogueError();
  const [fields, setFields] = useState(EMPTY);
  const [preview, setPreview] = useState<BulkEditResult | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<typeof EMPTY>) => { setFields((f) => ({ ...f, ...patch })); setPreview(null); };
  const close = (next: boolean) => { if (!next) { setFields(EMPTY); setPreview(null); } onOpenChange(next); };
  const body = bulkEditBody(fields, currency, ids);
  const money = (minor: number | null) => (minor === null || !currency ? "—" : formatMoney(minor, currency, { locale }));

  async function send(save: boolean) {
    if (!body) return;
    setBusy(true);
    const r = await bulkEditProducts({ ...body, preview: !save });
    setBusy(false);
    if (!r.ok) { toast.error(errorText(r)); return; }
    if (!save) { setPreview(r.data); return; }
    toast.success(t("done", { count: r.data.products }));
    close(false);
    onDone();
  }

  const percent = fields.price === "raisePercent" || fields.price === "lowerPercent";
  return (
    <Sheet open={open} onOpenChange={close}>
      <SheetContent size="lg" className="w-full gap-0">
        <SheetHeader>
          <SheetTitle>{t("title", { count: ids.length })}</SheetTitle>
          <SheetDescription>{t("description")}</SheetDescription>
        </SheetHeader>
        <form className="flex-1 space-y-4 overflow-y-auto px-4 pb-4" onSubmit={(e) => { e.preventDefault(); void send(false); }}>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="bulk-price">{t("price")}</Label>
              <OptionSelect id="bulk-price" className="w-full" value={fields.price} onValueChange={(v) => set({ price: v as typeof EMPTY.price })}
                options={PRICE.map((v) => ({ value: v, label: t(`priceModes.${v}`) }))} />
            </div>
            {fields.price !== "keep" && (
              <>
                <div className="space-y-1">
                  <Label htmlFor="bulk-price-value">{percent ? t("percent") : t("amount", { currency: currency ?? "—" })}</Label>
                  <Input id="bulk-price-value" inputMode="decimal" value={fields.priceValue} onChange={(e) => set({ priceValue: e.target.value })} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="bulk-round">{t("rounding")}</Label>
                  <OptionSelect id="bulk-round" className="w-full" value={fields.round} onValueChange={(v) => set({ round: v as BulkPriceRule["round"] })}
                    options={ROUND.map((v) => ({ value: v, label: t(`roundings.${v}`) }))} />
                </div>
              </>
            )}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="bulk-compare">{t("compareAt")}</Label>
              <OptionSelect id="bulk-compare" className="w-full" value={fields.compare} onValueChange={(v) => set({ compare: v as typeof EMPTY.compare })}
                options={COMPARE.map((v) => ({ value: v, label: t(`compareModes.${v}`) }))} />
            </div>
            {fields.compare === "set" && (
              <div className="space-y-1">
                <Label htmlFor="bulk-compare-value">{t("amount", { currency: currency ?? "—" })}</Label>
                <Input id="bulk-compare-value" inputMode="decimal" value={fields.compareValue} onChange={(e) => set({ compareValue: e.target.value })} />
              </div>
            )}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="bulk-add">{t("addTags")}</Label>
              <Input id="bulk-add" value={fields.add} onChange={(e) => set({ add: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="bulk-remove">{t("removeTags")}</Label>
              <Input id="bulk-remove" value={fields.remove} onChange={(e) => set({ remove: e.target.value })} />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">{t("tagsHint")}</p>
          <button type="submit" className="sr-only" tabIndex={-1} aria-hidden>{t("preview")}</button>

          {preview && (
            <div className="space-y-2" role="status">
              <p className="text-sm font-medium">{t("summary", { products: preview.products, variants: preview.variants, skipped: preview.skipped })}</p>
              {preview.lines.length > 0 && (
                <ul className="divide-y divide-border rounded-lg border border-border">
                  {preview.lines.map((line, i) => (
                    <li key={i} className="space-y-0.5 px-3 py-2 text-sm">
                      <p className="break-words">{line.name}{line.sku ? <span className="text-muted-foreground"> · {line.sku}</span> : null}</p>
                      {line.price_from !== line.price_to && <p className="text-xs tabular-nums text-muted-foreground">{t("priceLine", { from: money(line.price_from), to: money(line.price_to) })}</p>}
                      {line.compare_from !== line.compare_to && <p className="text-xs tabular-nums text-muted-foreground">{t("compareLine", { from: money(line.compare_from), to: money(line.compare_to) })}</p>}
                    </li>
                  ))}
                </ul>
              )}
              {preview.variants > preview.lines.length && <p className="text-xs text-muted-foreground">{t("more", { count: preview.variants - preview.lines.length })}</p>}
            </div>
          )}
        </form>
        <SheetFooter className="border-t border-border sm:flex-row sm:justify-end">
          <Button variant="outline" onClick={() => close(false)}>{t("cancel")}</Button>
          {preview && preview.products > 0
            ? <Button disabled={busy} onClick={() => void send(true)}>{busy && <Loader2 className="size-4 animate-spin" />}{t("apply")}</Button>
            : <Button disabled={busy || !body} onClick={() => void send(false)}>{busy && <Loader2 className="size-4 animate-spin" />}{t("preview")}</Button>}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
