"use client";

/**
 * Picking products for an order (Add order, Send a quote, Counter sale): search or scan, tap one to add it, then set how
 * many. A scanner types the SKU and presses Enter: the exact match (or the only result) goes straight in.
 */

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Minus, Plus, Search, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { listSellableVariants, type SellableVariant } from "./order-api";

export const MAX_QTY = 99;
/** Rows in sight; typing narrows them. */
const SHOWN = 6;

export interface OrderLine { variant: SellableVariant; qty: number }

/** The most of one product an order can take: its stock, or the limit when it is made to order. */
export const roomFor = (v: SellableVariant) => (v.available === null ? MAX_QTY : Math.min(MAX_QTY, Math.max(0, v.available)));

/** One more of a product: a new line, or one more on its line, never past what is in stock. */
export function addLine(lines: OrderLine[], variant: SellableVariant): OrderLine[] {
  if (roomFor(variant) <= 0) return lines;
  if (!lines.some((l) => l.variant.id === variant.id)) return [...lines, { variant, qty: 1 }];
  return lines.map((l) => (l.variant.id === variant.id ? { ...l, qty: Math.min(l.qty + 1, roomFor(variant)) } : l));
}

/** Sets how many; none removes the line. */
export function setLineQty(lines: OrderLine[], id: string, qty: number): OrderLine[] {
  return lines.flatMap((l) => (l.variant.id !== id ? [l] : qty <= 0 ? [] : [{ ...l, qty: Math.min(Math.floor(qty), roomFor(l.variant)) }]));
}

export const linesTotal = (lines: OrderLine[]) => lines.reduce((sum, l) => sum + l.variant.price_minor * l.qty, 0);

export function OrderLines({ lines, onLines, onCurrency, onAddresses, money, id, autoFocus, invalid }: {
  lines: OrderLine[];
  onLines: (change: (lines: OrderLine[]) => OrderLine[]) => void;
  /** The store's currency, once the products load. */
  onCurrency: (currency: string | null) => void;
  /** The products came with the news that "Deliver to" is switched on (A07, 175). */
  onAddresses?: (on: boolean) => void;
  money: (minor: number) => string;
  /** The search box's id, for a label. */
  id: string;
  autoFocus?: boolean;
  invalid?: boolean;
}) {
  const t = useTranslations("Commerce.counter");
  const [term, setTerm] = useState("");
  const [found, setFound] = useState<{ term: string; variants: SellableVariant[] } | null>(null);
  const box = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      void listSellableVariants(term).then((r) => {
        if (!live) return;
        setFound({ term, variants: r?.variants ?? [] });
        if (r?.currency) onCurrency(r.currency);
        if (r) onAddresses?.(r.contact_addresses === true);
      }).catch(() => { if (live) setFound({ term, variants: [] }); });
    }, term ? 200 : 0);
    return () => { live = false; clearTimeout(timer); };
  }, [term, onCurrency, onAddresses]);

  const take = (v: SellableVariant) => { onLines((prev) => addLine(prev, v)); setTerm(""); box.current?.focus(); };
  const onEnter = () => {
    const sku = term.trim().toLowerCase();
    if (!sku || found?.term !== term) return;
    const exact = found.variants.find((v) => v.sku.toLowerCase() === sku) ?? (found.variants.length === 1 ? found.variants[0] : null);
    if (exact) take(exact);
  };
  const stock = (v: SellableVariant) => (v.available === null ? t("madeToOrder") : t("stock", { count: v.available }));
  // The catalogue shows while there is something to find: at the start, and while typing.
  const browsing = term.trim() !== "" || lines.length === 0;

  return (
    <div className={cn("rounded-2xl bg-muted/60 p-1.5", invalid && "ring-1 ring-destructive/50")}>
      <div className="relative">
        <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input id={id} ref={box} type="search" autoFocus={autoFocus} value={term} maxLength={100} placeholder={t("productSearch")} aria-invalid={invalid || undefined}
          className="h-9 rounded-xl border-transparent bg-card ps-9 pointer-coarse:h-11"
          onChange={(e) => setTerm(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onEnter(); } }} />
      </div>
      {browsing && !found && <div aria-hidden className="space-y-2 px-2 py-3">{[0, 1, 2].map((n) => <div key={n} className="h-4 w-2/3 rounded-full bg-foreground/[0.07]" />)}</div>}
      {browsing && found && found.variants.length === 0 && <p className="px-2 py-3 text-[13px] text-muted-foreground">{term.trim() ? t("noProducts") : t("noneForSale")}</p>}
      {browsing && found && found.variants.length > 0 && (
        <ul className="pt-1" aria-label={t("products")}>
          {found.variants.slice(0, SHOWN).map((v) => (
            <li key={v.id}>
              <button type="button" disabled={roomFor(v) <= 0} onClick={() => take(v)}
                className="flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-xl px-2 py-1.5 text-start outline-none transition-colors duration-150 hover:bg-card focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-default disabled:opacity-50">
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-foreground">{v.name}</span>
                  <span className="block truncate text-xs text-muted-foreground">{stock(v)} · {v.sku}</span>
                </span>
                <span className="shrink-0 text-sm tabular-nums text-foreground">{money(v.price_minor)}</span>
                <Plus aria-hidden className="size-4 shrink-0 text-primary" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {lines.length > 0 && (
        <ul className="mt-1.5 divide-y divide-separator rounded-xl bg-card px-3" aria-label={t("cart")}>
          {lines.map(({ variant: v, qty }) => (
            <li key={v.id} data-order-line className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
              <span className="min-w-32 flex-1">
                <span className="block text-sm font-medium wrap-break-word text-foreground">{v.name}</span>
                <span className="block text-xs tabular-nums text-muted-foreground">{money(v.price_minor)} · {stock(v)}</span>
              </span>
              <span className="flex items-center rounded-full bg-muted">
                <Button type="button" variant="ghost" size="icon" className="rounded-full" aria-label={qty === 1 ? t("remove") : t("less")}
                  onClick={() => onLines((prev) => setLineQty(prev, v.id, qty - 1))}>
                  {qty === 1 ? <Trash2 aria-hidden /> : <Minus aria-hidden />}
                </Button>
                <input inputMode="numeric" aria-label={t("quantity", { name: v.name })} value={qty}
                  onFocus={(e) => e.target.select()}
                  onChange={(e) => { const n = Number(e.target.value.replace(/\D/g, "")); if (n > 0) onLines((prev) => setLineQty(prev, v.id, n)); }}
                  className="h-8 w-8 rounded-md bg-transparent text-center text-sm tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring" />
                <Button type="button" variant="ghost" size="icon" className="rounded-full" aria-label={t("more")} disabled={qty >= roomFor(v)}
                  onClick={() => onLines((prev) => setLineQty(prev, v.id, qty + 1))}><Plus aria-hidden /></Button>
              </span>
              <span className="w-24 shrink-0 text-end text-sm font-medium tabular-nums text-foreground">{money(v.price_minor * qty)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
