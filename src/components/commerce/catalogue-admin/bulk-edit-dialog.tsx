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
import { FormRow, FormRows } from "@/components/ui/form-rows";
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
export function bulkEditBody(f: typeof EMPTY, currency: string | null, ids: string[]): Omit<BulkEditBody, "preview" | "check"> | null {
  const body: Omit<BulkEditBody, "preview" | "check"> = { ids };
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
    const r = await bulkEditProducts({ ...body, preview: !save, ...(save && { check: preview?.check ?? null }) });
    // A price was saved elsewhere since the preview: nothing was changed, and the new preview is there to be looked at.
    const fresh = !r.ok && save && r.code === "conflict" ? await bulkEditProducts({ ...body, preview: true }) : null;
    setBusy(false);
    if (fresh) {
      setPreview(fresh.ok ? fresh.data : null);
      toast.error(t("changed"));
      return;
    }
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
          <FormRows>
            <FormRow label={t("price")}>
              <OptionSelect fit aria-label={t("price")} value={fields.price} onValueChange={(v) => set({ price: v as typeof EMPTY.price })}
                options={PRICE.map((v) => ({ value: v, label: t(`priceModes.${v}`) }))} />
            </FormRow>
            {fields.price !== "keep" && (
              <>
                <FormRow label={percent ? t("percent") : t("amount", { currency: currency ?? "—" })} htmlFor="bulk-price-value">
                  <Input id="bulk-price-value" inputMode="decimal" value={fields.priceValue} className="w-32 max-w-full border-transparent bg-card text-right tabular-nums" onChange={(e) => set({ priceValue: e.target.value })} />
                </FormRow>
                <FormRow label={t("rounding")}>
                  <OptionSelect fit aria-label={t("rounding")} value={fields.round} onValueChange={(v) => set({ round: v as BulkPriceRule["round"] })}
                    options={ROUND.map((v) => ({ value: v, label: t(`roundings.${v}`) }))} />
                </FormRow>
              </>
            )}
            <FormRow label={t("compareAt")}>
              <OptionSelect fit aria-label={t("compareAt")} value={fields.compare} onValueChange={(v) => set({ compare: v as typeof EMPTY.compare })}
                options={COMPARE.map((v) => ({ value: v, label: t(`compareModes.${v}`) }))} />
            </FormRow>
            {fields.compare === "set" && (
              <FormRow label={t("amount", { currency: currency ?? "—" })} htmlFor="bulk-compare-value">
                <Input id="bulk-compare-value" inputMode="decimal" value={fields.compareValue} className="w-32 max-w-full border-transparent bg-card text-right tabular-nums" onChange={(e) => set({ compareValue: e.target.value })} />
              </FormRow>
            )}
          </FormRows>
          <div className="space-y-1.5">
            <FormRows>
              <FormRow label={t("addTags")} htmlFor="bulk-add">
                <Input id="bulk-add" value={fields.add} className="w-60 max-w-full border-transparent bg-card" onChange={(e) => set({ add: e.target.value })} />
              </FormRow>
              <FormRow label={t("removeTags")} htmlFor="bulk-remove">
                <Input id="bulk-remove" value={fields.remove} className="w-60 max-w-full border-transparent bg-card" onChange={(e) => set({ remove: e.target.value })} />
              </FormRow>
            </FormRows>
            <p className="px-1 text-xs text-muted-foreground">{t("tagsHint")}</p>
          </div>
          <button type="submit" className="sr-only" tabIndex={-1} aria-hidden>{t("preview")}</button>

          {preview && (
            <div className="space-y-2" role="status">
              <p className="text-sm font-medium">{t("summary", { products: preview.products, variants: preview.variants, skipped: preview.skipped })}</p>
              {preview.lines.length > 0 && (
                <ul className="divide-y divide-separator rounded-2xl border border-border">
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
