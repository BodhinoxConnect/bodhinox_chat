"use client";

/**
 * The item lines of a payment link (backlog 332): name, quantity and the price of one, with the running total. The parent keeps
 * the lines as typed text; readPaymentItems turns them into what the API takes. The server works the total out again.
 */

import { useRef } from "react";
import { flushSync } from "react-dom";
import { Plus, X } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MoneyError } from "@/lib/commerce/money";
import { formatMoney } from "@/lib/format/money";
import { parseMoneyInput } from "@/lib/format/money-input";
import { ITEM_LIMITS, parsePaymentItems, paymentItemsTotal, type PaymentItem } from "@/lib/payments/link-items";

/** A line as typed: the price is text in the region's format. */
export interface ItemDraft {
  id: string;
  name: string;
  quantity: string;
  price: string;
}

/** undefined when the text is not clearly one amount. */
function minorOf(price: string, currency: string): number | undefined {
  try {
    return parseMoneyInput(price, currency);
  } catch (err) {
    if (!(err instanceof MoneyError)) throw err;
    return undefined;
  }
}

/** undefined when the text is not a whole number from 1: "1.5" is never read as 15. */
const quantityOf = (text: string): number | undefined => (/^0*[1-9]\d*$/.test(text.trim()) ? Number(text) : undefined);

function totalOf(items: Pick<PaymentItem, "quantity" | "unit_amount_minor">[]): number | null {
  try {
    return paymentItemsTotal(items);
  } catch (err) {
    if (!(err instanceof MoneyError)) throw err;
    return null;
  }
}

/** The typed lines as the API takes them with their sum, or null while one of them is not complete. */
export function readPaymentItems(drafts: readonly ItemDraft[], currency: string): { items: PaymentItem[]; total: number } | null {
  const items = parsePaymentItems(drafts.map((d) => ({ name: d.name, quantity: quantityOf(d.quantity), unit_amount_minor: minorOf(d.price, currency) })));
  const total = items && totalOf(items);
  return items && total !== null ? { items, total } : null;
}

export function PaymentItemsFields({ items, currency, onChange }: {
  items: readonly ItemDraft[];
  currency: string;
  onChange: (items: ItemDraft[]) => void;
}) {
  const t = useTranslations("Payments.create");
  const locale = useLocale();
  /** Focused at once after a removal: a moment later the sheet has already put the focus on itself. */
  const addButton = useRef<HTMLButtonElement>(null);
  const edit = (id: string, change: Partial<ItemDraft>) => onChange(items.map((item) => (item.id === id ? { ...item, ...change } : item)));
  // While typing, the lines that can be read already count.
  const total = totalOf(items.flatMap((item) => {
    const quantity = quantityOf(item.quantity), unit = minorOf(item.price, currency);
    return quantity === undefined || unit === undefined ? [] : [{ quantity, unit_amount_minor: unit }];
  }));

  return (
    <fieldset className="min-w-0 divide-y divide-separator rounded-2xl bg-muted/60 px-3">
      <legend className="sr-only">{t("items")}</legend>
      {items.map((item, index) => (
        <div key={item.id} role="group" aria-label={t("itemNumber", { number: index + 1 })} className="space-y-1.5 py-2">
          <div className="flex items-center gap-1.5">
            <Input autoFocus value={item.name} maxLength={ITEM_LIMITS.nameChars} placeholder={t("itemName")} aria-label={t("itemName")}
              className="min-w-0 flex-1 border-transparent bg-card" onChange={(e) => edit(item.id, { name: e.target.value })} />
            <Button type="button" variant="ghost" size="icon-sm" className="max-sm:size-11" title={t("removeItem", { number: index + 1 })} aria-label={t("removeItem", { number: index + 1 })}
              onClick={() => { flushSync(() => onChange(items.filter((other) => other.id !== item.id))); addButton.current?.focus(); }}>
              <X className="h-4 w-4" />
            </Button>
          </div>
          <div className="flex items-center gap-1.5">
            <Input inputMode="numeric" value={item.quantity} maxLength={4} aria-label={t("itemQuantity")}
              aria-invalid={(item.quantity.trim() !== "" && quantityOf(item.quantity) === undefined) || undefined}
              className="w-16 border-transparent bg-card text-center tabular-nums" onChange={(e) => edit(item.id, { quantity: e.target.value })} />
            <span aria-hidden className="text-sm text-muted-foreground">&times;</span>
            <Input inputMode="decimal" value={item.price} maxLength={20} placeholder={t("itemPrice")} aria-label={t("itemPrice")}
              aria-invalid={(item.price.trim() !== "" && minorOf(item.price, currency) === undefined) || undefined}
              className="min-w-0 flex-1 border-transparent bg-card text-right tabular-nums" onChange={(e) => edit(item.id, { price: e.target.value })} />
          </div>
        </div>
      ))}
      <div className="flex min-h-12 flex-wrap items-center justify-between gap-x-4 gap-y-1 py-1.5">
        <Button ref={addButton} type="button" variant="ghost" size="sm" className="-ml-2 text-primary max-sm:min-h-11" disabled={items.length >= ITEM_LIMITS.lines}
          onClick={() => onChange([...items, { id: crypto.randomUUID(), name: "", quantity: "1", price: "" }])}>
          <Plus className="h-4 w-4" /> {t("addItem")}
        </Button>
        {items.length > 0 && (
          <p aria-live="polite" className="text-sm font-semibold tabular-nums text-foreground">{t("total")} {total === null ? "\u2013" : formatMoney(total, currency, { locale })}</p>
        )}
      </div>
    </fieldset>
  );
}
