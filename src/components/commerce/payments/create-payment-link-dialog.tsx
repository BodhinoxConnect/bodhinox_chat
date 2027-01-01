"use client";

/**
 * Create a payment link (to share by copy, for an order, or from a deal). One
 * request id per attempt: a retry after an unknown outcome returns the same
 * link instead of creating another. With a chat to send to (a deal's contact)
 * "Send it to the customer now" sends the link into that chat through the
 * same request (one send per request id, the 24-hour window rule applies);
 * a refused send keeps the link and says why.
 *
 * While the server allows it (PAYMENT_REQUEST_ITEMS_ENABLED, backlog 332) the link can have item lines, whose sum then takes the
 * place of the typed amount, and an expiry date and time in the workspace time zone.
 */

import { useEffect, useState } from "react";
import { Check, Copy, Loader2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Input } from "@/components/ui/input";
import { DatePicker } from "@/components/ui/date-picker";
import { FormRow, FormRows } from "@/components/ui/form-rows";
import { useAuth } from "@/hooks/use-auth";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { isCurrencyCode, minorToDecimalString, MoneyError, parseMoney } from "@/lib/commerce/money";
import { canonicalAmount, moneyInputExample, moneyInputText, parseMoneyInput } from "@/lib/format/money-input";
import { MAX_EXPIRE_DAYS } from "@/lib/payments/link-items";
import { toZonedInput, zonedInputToIso } from "@/lib/time/workspace-time";
import { createPaymentLinkWithSend, requestItemsEnabled, type PaymentLinkItem } from "./payment-api";
import { PaymentItemsFields, readPaymentItems, type ItemDraft } from "./payment-items-fields";

/**
 * The dot-decimal `initialAmount` as the amount field shows it. Text that is not an amount of this currency
 * stays for staff to fix, unless the region would read it as another amount ("499.999" is 499,999 in Germany).
 */
export function initialAmountText(machine: string, currency: string): string {
  try {
    return moneyInputText(parseMoney(machine, currency), currency);
  } catch (err) {
    if (!(err instanceof MoneyError)) throw err;
  }
  try {
    parseMoneyInput(machine, currency);
    return "";
  } catch {
    return machine;
  }
}

export function CreatePaymentLinkDialog({
  open, onOpenChange, onCreated, orderId, initialAmount, initialCurrency, initialDescription, contactId, conversationId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (link: PaymentLinkItem) => void;
  /** Ties the link to an order; the order turns 'paid' when it is paid. */
  orderId?: string;
  /** A dot decimal the app built ("1234.50"), never typed text. */
  initialAmount?: string;
  initialCurrency?: string;
  initialDescription?: string;
  /** The customer the link is for (a deal's contact). */
  contactId?: string;
  /** The customer's chat: offers "Send it to the customer now". */
  conversationId?: string;
}) {
  const t = useTranslations("Payments.create");
  const tm = useTranslations("MoneyInput");
  const ts = useTranslations("Sales.paymentLink");
  const tv = useTranslations("Validation.payments");
  const { defaultCurrency } = useAuth();
  const tZone = useTranslations("TimeZonePicker");
  const { timeZone, zoneShort } = useWorkspaceTime();
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState("INR");
  const [description, setDescription] = useState("");
  const [sendNow, setSendNow] = useState(true);
  const [requestId, setRequestId] = useState("");
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<PaymentLinkItem | null>(null);
  const [copied, setCopied] = useState(false);
  const [allowItems, setAllowItems] = useState(false);
  const [items, setItems] = useState<ItemDraft[]>([]);
  /** A wall-clock time in the workspace time zone; empty: no chosen date. */
  const [expires, setExpires] = useState("");
  /** An earlier attempt of this opening may have made a link: every later one keeps its request id. Used only while items are allowed. */
  const [unresolved, setUnresolved] = useState(false);

  useEffect(() => {
    if (!open) return;
     
    setRequestId(crypto.randomUUID());
    setCreated(null);
    const openCurrency = initialCurrency || defaultCurrency || "INR";
    setAmount(initialAmount ? initialAmountText(initialAmount, openCurrency) : "");
    setCurrency(openCurrency);
    setDescription(initialDescription ?? "");
    setSendNow(true);
    setItems([]);
    setExpires("");
    setUnresolved(false);
     
  }, [open, initialAmount, initialCurrency, initialDescription, defaultCurrency]);

  useEffect(() => {
    if (!open) return;
    let live = true;
    // No answer: the dialog without items.
    void requestItemsEnabled("").catch(() => false).then((on) => { if (live) setAllowItems(on); });
    return () => { live = false; };
  }, [open]);

  const willSend = Boolean(conversationId) && sendNow;

  const submit = async () => {
    let canonical: string;
    const lines = items.length ? readPaymentItems(items, currency) : null;
    if (items.length && !lines) return void toast.error(t("itemIncomplete", { example: moneyInputExample(currency) }));
    const expiresAt = zonedInputToIso(expires, timeZone);
    if (expiresAt === undefined) return void toast.error(tv("invalid_expiry"));
    try {
      canonical = lines ? minorToDecimalString(lines.total, currency) : canonicalAmount(amount, currency);
    } catch (err) {
      if (!(err instanceof MoneyError)) throw err;
      return void toast.error(tm("retype", { example: moneyInputExample(currency) }));
    }
    setBusy(true);
    try {
      const { link, send } = await createPaymentLinkWithSend({
        amount: canonical,
        currency,
        description: description.trim() || undefined,
        ...(lines ? { items: lines.items } : {}),
        ...(expiresAt ? { expires_at: expiresAt } : {}),
        order_id: orderId,
        contact_id: conversationId ? undefined : contactId,
        ...(conversationId ? { conversation_id: conversationId } : {}),
        ...(willSend ? { send: true } : {}),
        client_request_id: requestId,
      }, t("failed"));
      setCreated(link);
      onCreated?.(link);
      if (link.status === "unknown" || link.status === "creating") toast.message(t("unknownHelp"));
      else if (willSend && send?.status === "sent") toast.success(ts("sent"));
      else if (willSend && send) toast.error(ts("sendRefused", { reason: "error" in send ? send.error : "" }));
    } catch (err) {
      const { status = 0, code } = err as { status?: number; code?: string };
      // A definite refusal created nothing; anything else keeps the id so the retry reconciles.
      const refused = (status >= 400 && status < 500 && status !== 409 && status !== 429)
        || (allowItems && (code === "provider_rejected" || code === "provider_auth"));
      const mayExist = allowItems && unresolved;
      if (!refused) setUnresolved(true);
      else if (!mayExist) setRequestId(crypto.randomUUID());
      // The link of the earlier attempt may exist, and this form cannot get past that: say where to look for it.
      const look = mayExist && (refused || code === "reference_conflict");
      toast.error(err instanceof Error ? err.message : t("failed"), ...(look ? [{ description: t("unknownHelp") }] : []));
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!created?.short_url) return;
    try {
      await navigator.clipboard.writeText(created.short_url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error(t("copyFailed"));
    }
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent size="md" className="w-full gap-0">
        <SheetHeader>
          <SheetTitle>{t("title")}</SheetTitle>
        </SheetHeader>
        <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-4">
        {created ? (
          <div className="space-y-2">
            <p className="text-sm">{created.short_url ? t("ready") : t("unknownHelp")}</p>
            {created.short_url && (
              <div className="flex gap-2">
                <Input readOnly value={created.short_url} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} aria-label={t("copy")} />
                <Button variant="outline" size="sm" onClick={() => void copy()} aria-label={t("copy")}>
                  {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                </Button>
              </div>
            )}
          </div>
        ) : (
          <>
          <FormRows>
            {items.length === 0 && <FormRow label={t("amount")} htmlFor="new-link-amount">
              <Input id="new-link-amount" inputMode="decimal" value={amount} maxLength={20} placeholder={isCurrencyCode(currency) ? moneyInputExample(currency) : "499.00"} className="w-40 max-w-full border-transparent bg-card text-right tabular-nums" onChange={(e) => setAmount(e.target.value)} />
            </FormRow>}
            <FormRow label={t("currency")} htmlFor="new-link-currency">
              <Input id="new-link-currency" value={currency} maxLength={3} className="w-20 border-transparent bg-card text-center uppercase"
                onChange={(e) => setCurrency(e.target.value.toUpperCase().replace(/[^A-Z]/g, ""))} />
            </FormRow>
            <FormRow label={t("description")} htmlFor="new-link-description">
              <Input id="new-link-description" value={description} maxLength={200} className="w-56 max-w-full border-transparent bg-card" onChange={(e) => setDescription(e.target.value)} />
            </FormRow>
            {allowItems && (
              <FormRow label={t("expires")} help={tZone("inZone", { zone: zoneShort })} htmlFor="new-link-expires">
                {/* The day limits only; the time picked first is an hour from now. The server checks the exact time. */}
                <DatePicker id="new-link-expires" time label={t("expires")} placeholder={t("expiresNone")} value={expires} onChange={setExpires}
                  today={toZonedInput(new Date(), timeZone).slice(0, 10)}
                  min={toZonedInput(new Date(Date.now() + 60 * 60_000), timeZone)}
                  max={toZonedInput(new Date(Date.now() + MAX_EXPIRE_DAYS * 24 * 60 * 60_000), timeZone)} />
              </FormRow>
            )}
            {conversationId && (
              <FormRow label={ts("sendNow")}>
                <Switch aria-label={ts("sendNow")} checked={sendNow} onCheckedChange={setSendNow} />
              </FormRow>
            )}
          </FormRows>
          {allowItems && <PaymentItemsFields items={items} currency={currency} onChange={setItems} />}
          </>
        )}
        </div>
        <SheetFooter className="border-t border-border sm:flex-row sm:justify-end">
          {created ? (
            <Button variant="outline" onClick={() => onOpenChange(false)}>{t("done")}</Button>
          ) : (
            <>
            <Button variant="outline" onClick={() => onOpenChange(false)}>{t("cancel")}</Button>
            <Button onClick={() => void submit()} disabled={busy || (items.length === 0 && !amount.trim()) || !/^[A-Z]{3}$/.test(currency) || !requestId}>
              {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              {t("submit")}
            </Button>
            </>
          )}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
