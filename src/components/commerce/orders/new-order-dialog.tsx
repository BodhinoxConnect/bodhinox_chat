"use client";

/**
 * Sales → Orders → New order: pick a customer and catalogue products with
 * quantities and see a running total. Only ids and quantities are sent; the
 * server prices every line from the catalogue (tax included), holds the stock
 * and answers with the stored order. With "Send a payment link" ticked, the
 * order's link is then made and sent into the customer's chat through the
 * payment links API (its durable send path and the 24-hour window rule).
 * "Deliver to" (A07, 175) offers the customer's saved addresses: only the id of the picked one is sent.
 * In quote mode the same form pre-fills a shop cart instead: the server sends its link with the storefront
 * link sender, and the customer's checkout works the prices out again.
 */

import { useCallback, useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { OptionSelect } from "@/components/ui/option-select";
import { ContactField } from "@/components/contacts/contact-field";
import type { PickedContact } from "@/components/ui/contact-picker";
import type { ContactOption } from "@/lib/contacts/contact-search";
import { formatMoney } from "@/lib/format/money";
import { addressText, contactAddresses, type SavedAddress } from "@/components/commerce/addresses-client";
import { createManualOrder, createQuote, type OrderDetail } from "./order-api";
import { linesTotal, OrderLines, type OrderLine } from "./order-lines";
import { sendOrderPaymentLink } from "./order-actions";
import { orderRef } from "@/lib/commerce/order-state";

export function NewOrderDialog({ open, mode = "order", onOpenChange, onCreated, defaultContact, conversationId }: {
  open: boolean;
  mode?: "order" | "quote";
  onOpenChange: (open: boolean) => void;
  onCreated: (order: OrderDetail) => void;
  /** Opened from a chat: this customer is already chosen (and can still be changed). */
  defaultContact?: ContactOption;
  /** The chat it was opened from; sent with an order for `defaultContact`. */
  conversationId?: string;
}) {
  const t = useTranslations("Sales.orders.new");
  const tOrders = useTranslations("Sales.orders");
  const tQuote = useTranslations("Commerce.orders.quote");
  const tAddress = useTranslations("Contacts.addresses");
  const tRetry = useTranslations("Contacts.redesign.profile");
  const quote = mode === "quote";
  const [hours, setHours] = useState("24");
  const locale = useLocale();
  const [contact, setContact] = useState<PickedContact | null>(null);
  const [currency, setCurrency] = useState<string | null>(null);
  const [lines, setLines] = useState<OrderLine[]>([]);
  const [note, setNote] = useState("");
  const [sendLink, setSendLink] = useState(true);
  const [requestId, setRequestId] = useState("");
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<{ contact?: string; lines?: string }>({});
  const [canDeliverTo, setCanDeliverTo] = useState(false);
  /** The addresses of the customer `of`: null while they load, "failed" when they could not be read. */
  const [saved, setSaved] = useState<{ of: string; list: SavedAddress[] | "failed" | null }>({ of: "", list: null });
  const [addressId, setAddressId] = useState("");
  const customerId = contact?.id ?? "";
  const asksAddress = open && !quote && canDeliverTo && customerId !== "";
  const loadAddresses = useCallback(async (id: string) => {
    setAddressId("");
    setSaved({ of: id, list: null });
    const answer = await contactAddresses(id);
    // An answer for a customer who is no longer the picked one goes nowhere.
    setSaved((now) => (now.of === id ? { of: id, list: answer.ok ? answer.data.addresses : "failed" } : now));
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reads the picked customer's addresses
    if (asksAddress) void loadAddresses(customerId);
  }, [asksAddress, customerId, loadAddresses]);
  const addresses = saved.of === customerId ? saved.list : null;
  useEffect(() => {
    if (!open) return;
     
    setRequestId(crypto.randomUUID());
    setContact(defaultContact ?? null);
    setLines([]);
    setNote("");
    setHours("24");
    setSendLink(true);
    setErrors({});
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset on open only; the default customer is read then
  }, [open]);

  const total = linesTotal(lines);
  const money = (minor: number) => {
    if (!currency) return String(minor);
    return formatMoney(minor, currency, { locale });
  };

  async function submit() {
    const next = { contact: contact ? undefined : t("needCustomer"), lines: lines.length === 0 ? t("needItems") : undefined };
    setErrors(next);
    if (!contact || lines.length === 0) return;
    setBusy(true);
    try {
      if (quote) {
        const q = await createQuote({
          contact_id: contact.id, client_request_id: requestId, note: note.trim() || null, expires_in_hours: Number(hours),
          lines: lines.map((l) => ({ variant_id: l.variant.id, qty: l.qty })),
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
        contact_id: contact.id,
        // Another customer picked here has no part in the open chat.
        ...(conversationId && contact.id === defaultContact?.id ? { conversation_id: conversationId } : {}),
        ...(addressId && Array.isArray(addresses) ? { address_id: addressId } : {}),
        client_request_id: requestId, note: note.trim() || null,
        lines: lines.map((l) => ({ variant_id: l.variant.id, qty: l.qty })),
      });
      if (!r.ok) {
        const key = r.code && t.has(`errors.${r.code}`) ? `errors.${r.code}` : "errors.generic";
        toast.error(r.code === "address_not_found" ? tAddress("gone") : t(key));
        if (r.code === "address_not_found") void loadAddresses(contact.id);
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

  const label = "block px-1 pb-1.5 text-[13px] font-semibold text-foreground";

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent size="md" className="w-full gap-0">
        <SheetHeader className="pr-12">
          <SheetTitle>{quote ? tQuote("title") : t("title")}</SheetTitle>
          <SheetDescription>{quote ? tQuote("description") : t("totalHelp")}</SheetDescription>
        </SheetHeader>
        <div className="flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 pb-4 text-sm">
          <div>
            <label htmlFor="new-order-customer" className={label}>{t("customer")}</label>
            <ContactField id="new-order-customer" value={contact} invalid={!!errors.contact}
              onChange={(next) => { setContact(next); setErrors((e) => ({ ...e, contact: undefined })); }} />
            {errors.contact && <p className="text-destructive px-1 pt-1.5 text-xs font-medium" role="alert">{errors.contact}</p>}
          </div>

          {asksAddress && (
            <div>
              <label htmlFor="new-order-address" className={label}>{tAddress("deliverTo")}</label>
              {addresses === "failed" ? (
                <p role="alert" className="px-1 text-[13px] text-muted-foreground">
                  {tAddress("loadFailed")}{" "}
                  <Button type="button" variant="link" size="sm" className="h-auto p-0" onClick={() => void loadAddresses(customerId)}>{tRetry("retry")}</Button>
                </p>
              ) : (
                <>
                  <OptionSelect id="new-order-address" value={addressId} onValueChange={setAddressId} disabled={!addresses?.length} aria-describedby="new-order-address-hint"
                    options={[{ value: "", label: tAddress("noAddress") }, ...(addresses ?? []).map((a) => ({ value: a.id, label: `${a.name}, ${addressText(a, locale)}` }))]} />
                  <p id="new-order-address-hint" className="px-1 pt-1.5 text-xs text-muted-foreground">
                    {addresses?.length === 0 ? tAddress("customerHasNone") : tAddress("deliverToHint")}
                  </p>
                </>
              )}
            </div>
          )}

          <div>
            <label htmlFor="new-order-products" className={label}>{t("items")}</label>
            <OrderLines id="new-order-products" lines={lines} onCurrency={setCurrency} onAddresses={setCanDeliverTo} money={money} invalid={!!errors.lines}
              onLines={(change) => { setLines(change); setErrors((e) => ({ ...e, lines: undefined })); }} />
            {errors.lines && <p className="text-destructive px-1 pt-1.5 text-xs font-medium" role="alert">{errors.lines}</p>}
          </div>

          <div>
            <label htmlFor="new-order-note" className={label}>{quote ? tQuote("note") : t("note")}</label>
            <Textarea id="new-order-note" rows={2} maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
          </div>

          {quote ? (
            <div>
              <span className={label}>{tQuote("expires")}</span>
              <SegmentedControl aria-label={tQuote("expires")} value={hours} onValueChange={setHours}
                options={["24", "48", "72", "168"].map((h) => ({ value: h, label: tQuote(`h${h}`) }))} />
            </div>
          ) : (
            <label className="bg-muted/60 flex min-h-12 cursor-pointer items-center gap-3 rounded-2xl px-4 py-2.5">
              <span className="min-w-0 flex-1 text-[13px] font-medium">{t("sendLink")}</span>
              <Switch checked={sendLink} onCheckedChange={(v) => setSendLink(v === true)} />
            </label>
          )}
        </div>
        <SheetFooter className="flex-row items-center gap-2 border-t border-border/70">
          <span className="me-auto min-w-0">
            <span className="block text-xs text-muted-foreground">{t("total")}</span>
            <strong className="block text-[17px] font-semibold tabular-nums" aria-live="polite">{currency ? money(total) : "—"}</strong>
          </span>
          <Button variant="outline" onClick={() => onOpenChange(false)}>{tOrders("cancel")}</Button>
          <Button disabled={busy || !requestId} onClick={() => void submit()}>
            {busy && <Loader2 className="size-4 animate-spin" />} {quote ? tQuote("send") : t("create")}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
