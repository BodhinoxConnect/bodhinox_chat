"use client";

/** The tabs of a tabs block: one line for each, which opens to its title and words, and the order they stand in. */
import { useState } from "react";
import { useTranslations } from "next-intl";
import { ArrowDown, ArrowUp, ChevronDown, Plus, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { TAB_COUNT, type FieldValues, type ShopField } from "@/lib/commerce/shop-sections";
import { useBuilder } from "./builder-context";
import { SpecField } from "./builder-fields";

type Pair = [title: FieldValues[string], words: FieldValues[string]];
/** The tabs as a list, up to the last one with something in it. */
export function tabsOf(values: FieldValues): Pair[] {
  const all = Array.from({ length: TAB_COUNT }, (_, i): Pair => [values[`tab${i + 1}`] ?? null, values[`tabText${i + 1}`] ?? null]);
  return all.slice(0, all.findLastIndex(([title, words]) => title || words) + 1);
}
/** The block with another list of tabs. */
export function withTabs(values: FieldValues, tabs: readonly Pair[]): FieldValues {
  const next = { ...values };
  for (let i = 0; i < TAB_COUNT; i++) [next[`tab${i + 1}`], next[`tabText${i + 1}`]] = tabs[i] ?? [null, null];
  return next;
}

export function TabsFields({ fields, values, idPrefix, onChange }: { fields: ShopField[]; values: FieldValues; idPrefix: string; onChange: (next: FieldValues, key?: string) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  const written = tabsOf(values);
  /** How many are listed: one that was added has nothing to keep yet. */
  const [listed, setListed] = useState(2);
  const [open, setOpen] = useState(0);
  const count = Math.max(2, listed, written.length);
  const tabs = Array.from({ length: count }, (_, i): Pair => written[i] ?? [null, null]);
  const move = (from: number, to: number) => {
    const next = [...tabs];
    [next[from], next[to]] = [next[to], next[from]];
    setListed(count);
    onChange(withTabs(values, next));
    setOpen(to);
  };
  const tool = "shrink-0 pointer-coarse:size-11";
  return (
    <>
      <p className="text-xs text-muted-foreground">{t("tabsBlock.hint")}</p>
      <ul className="space-y-2">
        {tabs.map(([title], i) => {
          const n = i + 1, on = open === i;
          return (
            <li key={i} className="rounded-lg border border-border">
              <button type="button" aria-expanded={on} onClick={() => setOpen(on ? -1 : i)}
                className="flex min-h-11 w-full items-center gap-2 rounded-lg px-3 text-left text-[13px] font-medium outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                <span className="min-w-0 flex-1 truncate">{title ?? t("tabsBlock.tab", { n })}</span><ChevronDown className={cn("size-4 shrink-0 text-muted-foreground transition-transform", on && "rotate-180")} aria-hidden />
              </button>
              {on && (
                <div className="space-y-3 border-t border-border p-3">
                  {fields.filter((f) => f.key === `tab${n}` || f.key === `tabText${n}`).map((f) => <SpecField key={f.key} field={f} values={values} idPrefix={idPrefix} onChange={onChange} />)}
                  {canEdit && (
                    <div className="flex items-center justify-end gap-1">
                      <Button type="button" size="icon-sm" variant="ghost" className={tool} disabled={i === 0} aria-label={t("tabsBlock.up", { n })} title={t("tabsBlock.up", { n })} onClick={() => move(i, i - 1)}><ArrowUp /></Button>
                      <Button type="button" size="icon-sm" variant="ghost" className={tool} disabled={n === count} aria-label={t("tabsBlock.down", { n })} title={t("tabsBlock.down", { n })} onClick={() => move(i, i + 1)}><ArrowDown /></Button>
                      <Button type="button" size="icon-sm" variant="ghost" className={tool} disabled={count <= 2} aria-label={t("tabsBlock.remove", { n })} title={t("tabsBlock.remove", { n })}
                        onClick={() => { setListed(count - 1); onChange(withTabs(values, tabs.filter((_, j) => j !== i))); setOpen(Math.min(i, count - 2)); }}><Trash2 /></Button>
                    </div>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {canEdit && count < TAB_COUNT && <Button type="button" size="sm" variant="outline" className="w-full pointer-coarse:min-h-11" onClick={() => { setListed(count + 1); setOpen(count); }}><Plus />{t("tabsBlock.add")}</Button>}
    </>
  );
}
