"use client";

/**
 * Sales → Orders → New order: pick a customer and catalogue products with
 * quantities and see a running total. Only ids and quantities are sent; the
 * server prices every line from the catalogue (tax included), holds the stock
 * and answers with the stored order. With "Send a payment link" ticked, the
 * order's link is then made and sent into the customer's chat through the
 * payment links API (its durable send path and the 24-hour window rule).
 * In quote mode the same form pre-fills a shop cart instead: the server sends its link with the storefront
 * link sender, and the customer's checkout works the prices out again.
 */

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { FileText, Loader2, Plus, Search, ShoppingCart, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { searchContacts, type ContactOption } from "@/lib/contacts/contact-search";
import { formatMoney } from "@/lib/format/money";
import { createManualOrder, createQuote, listSellableVariants, type OrderDetail, type SellableVariant } from "./order-api";
import { sendOrderPaymentLink } from "./order-actions";
import { orderRef } from "@/lib/commerce/order-state";
import { withChosenOption } from "./customer-options";
import { OptionSelect } from "@/components/ui/option-select";

const MAX_QTY = 99;

interface Line { key: number; variantId: string; qty: string }

export function NewOrderDialog({ open, mode = "order", onOpenChange, onCreated, defaultContact }: {
  open: boolean;
  mode?: "order" | "quote";
  onOpenChange: (open: boolean) => void;
  onCreated: (order: OrderDetail) => void;
  /** Opened from a chat: this customer is already chosen (and can still be changed). */
  defaultContact?: ContactOption;
}) {
  const t = useTranslations("Sales.orders.new");
  const tOrders = useTranslations("Sales.orders");
  const tQuote = useTranslations("Commerce.orders.quote");
  const quote = mode === "quote";
  const [hours, setHours] = useState("24");
  const locale = useLocale();
  const [search, setSearch] = useState("");
  const [contacts, setContacts] = useState<ContactOption[]>([]);
  const [contactId, setContactId] = useState("");
  /** The chosen customer, kept so a later search that does not return them still shows them in the select. */
  const [chosenContact, setChosenContact] = useState<ContactOption | null>(null);
  const [catalogue, setCatalogue] = useState<{ variants: SellableVariant[]; currency: string | null } | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [note, setNote] = useState("");
  const [sendLink, setSendLink] = useState(true);
  const [requestId, setRequestId] = useState("");
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<{ contact?: string; lines?: string }>({});
  const [productSearch, setProductSearch] = useState("");
  /** Every variant seen in this dialog (the picker lists at most 100 per search), so a chosen line keeps its price. */
  const [known, setKnown] = useState<Map<string, SellableVariant>>(new Map());

  useEffect(() => {
    if (!open) return;
     
    setRequestId(crypto.randomUUID());
    setContactId(defaultContact?.id ?? "");
    setChosenContact(defaultContact ?? null);
    setSearch("");
    setNote("");
    setHours("24");
    setSendLink(true);
    setErrors({});
    setCatalogue(null);
    setProductSearch("");
    setKnown(new Map());
     
    let live = true;
    void listSellableVariants().then((r) => {
      if (!live) return;
      const value = r ?? { variants: [], currency: null };
      setCatalogue(value);
      setKnown(new Map(value.variants.map((v) => [v.id, v])));
      setLines(value.variants[0] ? [{ key: 1, variantId: value.variants[0].id, qty: "1" }] : []);
    });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset on open only; the default customer is read then
  }, [open]);

  // Product search: narrows the picker on the server (name or SKU); lines already chosen keep their product.
  useEffect(() => {
    if (!open || catalogue === null) return;
    let live = true;
    const timer = setTimeout(() => {
      void listSellableVariants(productSearch).then((r) => {
        if (!live || !r) return;
        setKnown((prev) => {
          const next = new Map(prev);
          for (const v of r.variants) next.set(v.id, v);
          return next;
        });
        setCatalogue((prev) => (prev ? { variants: r.variants, currency: r.currency ?? prev.currency } : prev));
      });
    }, 250);
    return () => { live = false; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refetch on the search text only
  }, [open, productSearch]);

  useEffect(() => {
    if (!open) return;
    let live = true;
    // Name or phone; waits 300ms after typing.
    const timer = setTimeout(() => {
      searchContacts(search, 25).then((rows) => { if (live) setContacts(rows); }).catch(() => { if (live) setContacts([]); });
    }, 300);
    return () => { live = false; clearTimeout(timer); };
  }, [open, search]);

  const byId = known;
  const currency = catalogue?.currency ?? null;
  const qtyOf = (l: Line) => Math.min(Math.max(Math.floor(Number(l.qty) || 0), 0), MAX_QTY);
  const total = lines.reduce((sum, l) => sum + (byId.get(l.variantId)?.price_minor ?? 0) * qtyOf(l), 0);
  const money = (minor: number) => {
    if (!currency) return String(minor);
    return formatMoney(minor, currency, { locale });
  };

  const update = (key: number, patch: Partial<Line>) => setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const addLine = () => setLines((prev) => [...prev, { key: Math.max(0, ...prev.map((l) => l.key)) + 1, variantId: catalogue?.variants[0]?.id ?? "", qty: "1" }]);

  async function submit() {
    const merged = new Map<string, number>();
    for (const l of lines) if (l.variantId && qtyOf(l) > 0) merged.set(l.variantId, (merged.get(l.variantId) ?? 0) + qtyOf(l));
    const short = [...merged].find(([id, qty]) => { const v = byId.get(id); return v && v.available !== null && qty > v.available; });
    const next = {
      contact: contactId ? undefined : t("needCustomer"),
      lines: merged.size === 0 ? t("needItems") : short ? t("errors.out_of_stock") : [...merged.values()].some((q) => q > MAX_QTY) ? t("errors.invalid") : undefined,
    };
    setErrors(next);
    if (next.contact || next.lines) return;
    setBusy(true);
    try {
      if (quote) {
        const q = await createQuote({
          contact_id: contactId, client_request_id: requestId, note: note.trim() || null, expires_in_hours: Number(hours),
          lines: [...merged].map(([variant_id, qty]) => ({ variant_id, qty })),
        });
        if (!q.ok) {
          toast.error(q.code && tQuote.has(`errors.${q.code}`) ? tQuote(`errors.${q.code}`)
            : q.code && t.has(`errors.${q.code}`) ? t(`errors.${q.code}`) : tQuote("errors.generic"));
          // A definite refusal sent nothing; a new click may try again with a fresh id. An uncertain send keeps its id.
          if (q.status >= 400 && q.status < 500 && q.status !== 429) setRequestId(crypto.randomUUID());
          return;
        }
        toast.success(tQuote("sent"));
        onOpenChange(false);
        return;
      }
      const r = await createManualOrder({
        contact_id: contactId, client_request_id: requestId, note: note.trim() || null,
        lines: [...merged].map(([variant_id, qty]) => ({ variant_id, qty })),
      });
      if (!r.ok) {
        const key = r.code && t.has(`errors.${r.code}`) ? `errors.${r.code}` : "errors.generic";
        toast.error(t(key));
        // A definite refusal made nothing; a new click may try again with a fresh id.
        if (r.status >= 400 && r.status < 500 && r.status !== 429) setRequestId(crypto.randomUUID());
        return;
      }
      const order = r.value;
      toast.success(t("created", { ref: orderRef(order) }));
      if (sendLink) {
        try {
          const outcome = await sendOrderPaymentLink(order, tOrders("linkDescription", { ref: orderRef(order) }), tOrders("linkFailed"));
          if (outcome.kind === "sent") toast.success(tOrders("linkSent"));
          else if (outcome.kind === "copied") toast.success(tOrders("linkNoChat"));
          else toast.error(tOrders("linkNotSent", { reason: outcome.reason || tOrders("linkFailed") }));
        } catch (err) {
          toast.error(err instanceof Error && err.message ? err.message : tOrders("linkFailed"));
        }
      }
      onOpenChange(false);
      onCreated(order);
    } catch {
      toast.error(t("errors.generic"));
    } finally {
      setBusy(false);
    }
  }

  const noProducts = catalogue !== null && known.size === 0;
  const contactOptions = withChosenOption(contacts, chosenContact);

  // Apple-style: small uppercase section labels over inset cards; soft filled fields; the total as
  // the items card's last row; the payment link as a settings row with a switch; pill buttons.
  const label = "text-muted-foreground block px-1 pb-1 text-[11px] font-semibold tracking-wide uppercase";
  const field = "bg-card ring-border/60 h-9 rounded-xl border-transparent text-[13px] ring-1";
  const HeadIcon = quote ? FileText : ShoppingCart;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent size="md" className="w-full gap-0">
        <SheetHeader className="flex-row items-center gap-3 pr-12">
          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-amber-500/12 text-amber-600 dark:text-amber-400" aria-hidden>
            <HeadIcon className="size-[18px]" />
          </span>
          <div className="min-w-0 space-y-0.5">
            <SheetTitle className="text-[15px] font-semibold">{quote ? tQuote("title") : t("title")}</SheetTitle>
            <SheetDescription className="text-[12px] leading-4">{quote ? tQuote("description") : t("totalHelp")}</SheetDescription>
          </div>
        </SheetHeader>
        <div className="flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 pb-4 text-sm">
          <div>
            <label htmlFor="new-order-customer-search" className={label}>{t("customer")}</label>
            <div className={cn("bg-muted/60 space-y-1.5 rounded-2xl p-1.5 ring-1", errors.contact ? "ring-destructive/50" : "ring-transparent")}>
              <div className="relative">
                <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" aria-hidden />
                <Input id="new-order-customer-search" placeholder={t("customerSearch")} value={search} onChange={(e) => setSearch(e.target.value)}
                  className={cn(field, "pl-9")} />
              </div>
              <OptionSelect
                aria-label={t("customer")}
                invalid={!!errors.contact}
                value={contactId}
                className={field}
                onValueChange={(id) => {
                  setContactId(id);
                  setChosenContact(contactOptions.find((c) => c.id === id) ?? null);
                }}
                options={[
                  { value: "", label: t("chooseCustomer") },
                  ...contactOptions.map((c) => ({ value: c.id, label: c.name || c.phone || c.id.slice(0, 8) })),
                ]}
              />
            </div>
            {errors.contact && <p className="text-destructive px-1 pt-1 text-[12px] font-medium">{errors.contact}</p>}
          </div>

          <fieldset>
            <legend className={label}>{t("items")}</legend>
            <div className={cn("bg-muted/60 space-y-1.5 rounded-2xl p-1.5 ring-1", errors.lines ? "ring-destructive/50" : "ring-transparent")}>
              {catalogue !== null && (
                <div className="relative">
                  <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" aria-hidden />
                  <Input aria-label={t("productSearch")} placeholder={t("productSearch")} value={productSearch} maxLength={100}
                    onChange={(e) => setProductSearch(e.target.value)} className={cn(field, "pl-9")} />
                </div>
              )}
              {catalogue === null && <div className="flex justify-center py-3"><Loader2 className="text-muted-foreground size-4 animate-spin" /></div>}
              {noProducts && <p className="text-muted-foreground px-2 py-2 text-[12px]">{t("noProducts")}</p>}
              {lines.map((l) => {
                const v = byId.get(l.variantId);
                return (
                  <div key={l.key} data-order-line className="bg-card ring-border/60 space-y-1 rounded-xl p-1.5 ring-1">
                    <div className="flex items-center gap-1.5">
                      <OptionSelect
                        aria-label={t("product")}
                        className="bg-muted/60 h-9 min-w-0 flex-1 rounded-lg border-transparent text-[13px]"
                        value={l.variantId}
                        onValueChange={(id) => update(l.key, { variantId: id })}
                        options={[
                          ...(v && !catalogue?.variants.some((opt) => opt.id === v.id) ? [{ value: v.id, label: `${v.name} · ${money(v.price_minor)}` }] : []),
                          ...(catalogue?.variants ?? []).map((opt) => ({ value: opt.id, label: `${opt.name} · ${money(opt.price_minor)}` })),
                        ]}
                      />
                      <Input aria-label={t("qty")} type="number" inputMode="numeric" min={1} max={MAX_QTY} step={1}
                        className="bg-muted/60 h-9 w-16 shrink-0 rounded-lg border-transparent text-center text-[13px] tabular-nums"
                        value={l.qty} onChange={(e) => update(l.key, { qty: e.target.value })} />
                      <button type="button" aria-label={t("removeItem")} disabled={lines.length === 1}
                        onClick={() => setLines((prev) => prev.filter((x) => x.key !== l.key))}
                        className="text-muted-foreground hover:text-destructive hover:bg-destructive/10 grid size-8 shrink-0 place-items-center rounded-lg transition-colors disabled:opacity-30 disabled:hover:bg-transparent">
                        <Trash2 className="size-4" aria-hidden />
                      </button>
                    </div>
                    {v && (
                      <p className="text-muted-foreground px-1.5 text-[11px]">
                        {v.available === null ? t("madeToOrder") : t("stock", { count: v.available })} · {v.sku}
                      </p>
                    )}
                  </div>
                );
              })}
              {!noProducts && catalogue !== null && (
                <button type="button" onClick={addLine}
                  className="text-primary hover:bg-primary/10 inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium transition-colors">
                  <Plus className="size-3.5" aria-hidden /> {t("addItem")}
                </button>
              )}
              <div className="border-border/70 flex items-baseline justify-between border-t px-2 pt-2 pb-1">
                <span className="text-muted-foreground text-[13px]">{t("total")}</span>
                <strong className="text-[18px] font-semibold tracking-tight tabular-nums" aria-live="polite">{money(total)}</strong>
              </div>
            </div>
            {errors.lines && <p className="text-destructive px-1 pt-1 text-[12px] font-medium">{errors.lines}</p>}
          </fieldset>

          <div>
            <label htmlFor="new-order-note" className={label}>{quote ? tQuote("note") : t("note")}</label>
            <textarea id="new-order-note" rows={2} maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)}
              className="bg-muted/60 focus:ring-primary/35 field-sizing-content max-h-40 min-h-16 w-full resize-none rounded-2xl px-3 py-2.5 text-[13px] leading-5 ring-1 ring-transparent outline-none transition-shadow" />
          </div>

          {quote ? (
            <div>
              <span id="new-quote-hours" className={label}>{tQuote("expires")}</span>
              <div role="radiogroup" aria-labelledby="new-quote-hours" className="bg-muted grid grid-cols-4 gap-0.5 rounded-xl p-1">
                {["24", "48", "72", "168"].map((h) => (
                  <button key={h} type="button" role="radio" aria-checked={hours === h} onClick={() => setHours(h)}
                    className={cn("h-8 min-w-0 truncate rounded-lg px-1.5 text-[12px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                      hours === h ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}>
                    {tQuote(`h${h}`)}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <label className="bg-muted/60 flex min-h-12 cursor-pointer items-center gap-3 rounded-2xl px-4 py-2.5">
              <span className="min-w-0 flex-1 text-[13px] font-medium">{t("sendLink")}</span>
              <Switch checked={sendLink} onCheckedChange={(v) => setSendLink(v === true)} />
            </label>
          )}
        </div>
        <SheetFooter className="border-border/70 flex-row justify-end gap-2 border-t">
          <Button variant="outline" className="rounded-full" onClick={() => onOpenChange(false)}>{tOrders("cancel")}</Button>
          <Button className="rounded-full" disabled={busy || noProducts || catalogue === null || !requestId} onClick={() => void submit()}>
            {busy && <Loader2 className="size-4 animate-spin" />} {quote ? tQuote("send") : t("create")}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
