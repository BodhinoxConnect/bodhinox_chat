"use client";

/**
 * "Send payment link" from the inbox: an amount, an optional description
 * and message, then the server creates a Razorpay link and sends it from
 * the conversation's number. One request id per attempt, so a double click
 * or a retry after an unknown outcome never creates or sends twice. When
 * the link exists but the message did not go out, "Send again" re-sends
 * that same link instead of creating a new one.
 *
 * WhatsApp Pay (v2.1-a, build flag NEXT_PUBLIC_WHATSAPP_PAY_ENABLED): when the
 * conversation is eligible, a "Pay in chat" | "Payment link" choice appears and
 * "Pay in chat" sends a native "Review and pay" bubble instead. With the flag
 * off, or when the eligibility check fails or says link, the dialog is exactly
 * the payment-link dialog (and no eligibility request is made with the flag off).
 */

import { useEffect, useState } from "react";
import { CreditCard, IndianRupee, Link2, Loader2, Send } from "lucide-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/hooks/use-auth";
import { authFetch } from "@/lib/auth/client";
import { isCurrencyCode, MoneyError } from "@/lib/commerce/money";
import { canonicalAmount, moneyInputExample } from "@/lib/format/money-input";
import { whatsappPayUiEnabled } from "@/lib/payments/whatsapp-pay/enabled";
import { cn } from "@/lib/utils";

const MESSAGE_MAX = 900;
const DESCRIPTION_MAX = 200;
const EXPIRY_CHOICES = ["none", "60", "1440", "10080"] as const;

interface CreatedLink {
  id: string;
  short_url: string | null;
  status: string;
}

type SendOutcome = { status: "sent" | "refused" | "rejected" | "uncertain"; error?: string } | null;

export type PayMethod = "pay_in_chat" | "link";

/** The methods to offer: both (pay in chat first) only when the UI flag is on and the server says eligible. */
export function payMethodChoices(uiEnabled: boolean, eligibility: { pay_in_chat?: boolean } | null | undefined): PayMethod[] {
  return uiEnabled && eligibility?.pay_in_chat === true ? ["pay_in_chat", "link"] : ["link"];
}

/** A refused pay-in-chat request (4xx other than a conflict or rate limit) wrote nothing: the next try is new. */
export function payRefusedDefinitely(status: number): boolean {
  return status >= 400 && status < 500 && status !== 409 && status !== 429;
}

/**
 * Whether a failed create should get a new request id. A 4xx other than a
 * reference conflict means nothing was created. A 502 whose code says
 * Razorpay definitely refused it (provider_rejected / provider_auth: the row
 * is already marked failed) also rotates, so the agent can fix the amount and
 * try again. Any other 5xx or a network failure keeps the id, so the retry
 * reconciles instead of creating.
 */
export function createRejectedDefinitely(status: number, code?: string): boolean {
  if (code === "provider_rejected" || code === "provider_auth") return true;
  return status >= 400 && status < 500 && status !== 409 && status !== 429;
}

export function SendPaymentLinkDialog({ open, onOpenChange, conversationId }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conversationId: string;
}) {
  const t = useTranslations("Inbox.sendPaymentLink");
  const tm = useTranslations("MoneyInput");
  const { defaultCurrency } = useAuth();
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState("INR");
  const [description, setDescription] = useState("");
  const [message, setMessage] = useState("");
  const [expiry, setExpiry] = useState<(typeof EXPIRY_CHOICES)[number]>("1440");
  const [busy, setBusy] = useState(false);
  const [requestId, setRequestId] = useState("");
  const [link, setLink] = useState<CreatedLink | null>(null);
  const [lastSend, setLastSend] = useState<SendOutcome>(null);
  const [eligibility, setEligibility] = useState<{ pay_in_chat?: boolean } | null>(null);
  const [method, setMethod] = useState<PayMethod>("link");
  const [payUncertain, setPayUncertain] = useState(false);

  useEffect(() => {
    if (!open) return;
    setRequestId(crypto.randomUUID());
    setLink(null);
    setLastSend(null);
    setCurrency(defaultCurrency || "INR");
    setMessage((m) => m || t("defaultMessage"));
  }, [open, defaultCurrency, t]);

  // WhatsApp Pay: only with the build flag on, one eligibility check per opening.
  useEffect(() => {
    setEligibility(null);
    setMethod("link");
    setPayUncertain(false);
    if (!open || !whatsappPayUiEnabled()) return;
    let cancelled = false;
    authFetch(`/api/payments/whatsapp-pay/eligibility?conversation_id=${encodeURIComponent(conversationId)}`)
      .then(async (res) => (res.ok ? ((await res.json()) as { pay_in_chat?: boolean }) : null))
      .catch(() => null)
      .then((value) => {
        if (cancelled) return;
        setEligibility(value);
        setMethod(payMethodChoices(true, value)[0]);
      });
    return () => { cancelled = true; };
  }, [open, conversationId]);

  const choices = payMethodChoices(whatsappPayUiEnabled(), eligibility);
  const payInChat = choices.includes("pay_in_chat") && method === "pay_in_chat";

  const finish = (send: SendOutcome) => {
    setLastSend(send);
    if (send?.status === "sent") {
      toast.success(t("sent"));
      setAmount("");
      setDescription("");
      onOpenChange(false);
      return;
    }
    toast.error(send?.error || t("sendFailed"));
    // A refusal or Meta's rejection sent nothing: the next try is a new send.
    // An uncertain outcome keeps the id so it is never sent twice.
    if (send?.status !== "uncertain") setRequestId(crypto.randomUUID());
  };

  /** The amount for the API, or null (with a toast) when the text is not clearly one amount: nothing is sent. */
  const readAmount = (code: string): string | null => {
    try {
      return canonicalAmount(amount, code);
    } catch (err) {
      if (!(err instanceof MoneyError)) throw err;
      toast.error(tm("retype", { example: moneyInputExample(code) }));
      return null;
    }
  };

  const create = async () => {
    const canonical = readAmount(currency);
    if (canonical === null) return;
    setBusy(true);
    try {
      const res = await authFetch("/api/payments/links", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          amount: canonical,
          currency,
          description: description.trim() || undefined,
          message,
          conversation_id: conversationId,
          expire_minutes: expiry === "none" ? undefined : Number(expiry),
          send: true,
          client_request_id: requestId,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string; code?: string; link?: CreatedLink; send?: SendOutcome };
      if (!res.ok) {
        if (createRejectedDefinitely(res.status, json.code)) setRequestId(crypto.randomUUID());
        toast.error(json.error || t("createFailed"));
        return;
      }
      if (json.link?.status === "failed") {
        // A replay found the earlier, refused create: nothing exists to send.
        // Start a fresh attempt and keep the form editable.
        setRequestId(crypto.randomUUID());
        toast.error(t("createFailed"));
        return;
      }
      if (json.link) setLink(json.link);
      if (!json.send) {
        // Created but not sendable yet (its outcome is being confirmed).
        toast.error(t("notReady"));
        return;
      }
      finish(json.send);
    } catch {
      toast.error(t("createFailed"));
    } finally {
      setBusy(false);
    }
  };

  const sendPayInChat = async () => {
    const canonical = readAmount("INR");
    if (canonical === null) return;
    setBusy(true);
    try {
      const res = await authFetch("/api/payments/whatsapp-pay/requests", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          amount: canonical,
          currency: "INR",
          description: description.trim() || undefined,
          message,
          conversation_id: conversationId,
          expire_minutes: expiry === "none" ? undefined : Number(expiry),
          client_request_id: requestId,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string; code?: string; send?: SendOutcome };
      if (!res.ok || !json.send) {
        // Refused before anything was written: a new id; the agent may switch to "Payment link".
        if (payRefusedDefinitely(res.status)) setRequestId(crypto.randomUUID());
        toast.error(json.error || t("sendFailed"));
        return;
      }
      if (json.send.status === "sent") {
        setLastSend(json.send);
        toast.success(t("payInChatSent"));
        setAmount("");
        setDescription("");
        onOpenChange(false);
        return;
      }
      if (json.send.status === "uncertain") {
        // Never sent again: keep the id and offer only Close.
        setLastSend(json.send);
        setPayUncertain(true);
        toast.error(t("payInChatUncertain"));
        return;
      }
      finish(json.send);
    } catch {
      toast.error(t("sendFailed"));
    } finally {
      setBusy(false);
    }
  };

  const resend = async () => {
    if (!link) return;
    setBusy(true);
    try {
      const res = await authFetch(`/api/payments/links/${link.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "send", message, client_request_id: requestId }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string; send?: SendOutcome };
      if (json.send) finish(json.send);
      else toast.error(json.error || t("sendFailed"));
    } catch {
      toast.error(t("sendFailed"));
    } finally {
      setBusy(false);
    }
  };

  const ready = !busy && Boolean(requestId) && (link ? true : amount.trim().length > 0 && (payInChat || /^[A-Z]{3}$/.test(currency)));

  const label = "text-muted-foreground block px-1 pb-1 text-[11px] font-semibold tracking-wide uppercase";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-3 sm:max-w-md">
        <DialogHeader className="flex-row items-center gap-3 pe-8">
          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-emerald-500/12 text-emerald-600 dark:text-emerald-400" aria-hidden>
            <IndianRupee className="size-[18px]" />
          </span>
          <DialogTitle className="text-[15px] font-semibold">{t("title")}</DialogTitle>
        </DialogHeader>
        {choices.length > 1 && !link && (
          <div>
            <span id="pay-method" className={label}>{t("method")}</span>
            <div role="radiogroup" aria-labelledby="pay-method" className="bg-muted grid grid-cols-2 gap-0.5 rounded-xl p-1">
              {choices.map((c) => (
                <button key={c} type="button" role="radio" aria-checked={method === c} disabled={busy || payUncertain} onClick={() => setMethod(c)}
                  className={cn("h-8 min-w-0 truncate rounded-lg px-2 text-[12px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                    method === c ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}>
                  {c === "pay_in_chat" ? t("payInChat") : t("paymentLink")}
                </button>
              ))}
            </div>
            {payInChat && <p className="text-muted-foreground px-1 pt-1 text-[11px] leading-4">{t("payInChatHelp")}</p>}
          </div>
        )}
        {link ? (
          <div className="bg-muted/60 space-y-1.5 rounded-2xl p-3 text-[13px]">
            <p className="font-medium">{t("linkCreated")}</p>
            {link.short_url && <p className="text-muted-foreground font-mono text-[12px] break-all">{link.short_url}</p>}
            {lastSend?.status === "uncertain" && <p className="text-[12px] text-amber-600 dark:text-amber-400">{t("uncertainHelp")}</p>}
          </div>
        ) : (
          <div className="space-y-3">
            {/* The amount, large, with its currency beside it (Apple Pay style). */}
            <div className="bg-muted/60 focus-within:ring-primary/35 flex items-center gap-2 rounded-2xl px-4 py-3 ring-1 ring-transparent transition-shadow">
              <div className="min-w-0 flex-1">
                <label htmlFor="pay-amount" className="text-muted-foreground block text-[11px] font-semibold tracking-wide uppercase">{t("amount")}</label>
                <input id="pay-amount" inputMode="decimal" value={amount} maxLength={20} placeholder={payInChat || isCurrencyCode(currency) ? moneyInputExample(payInChat ? "INR" : currency) : "499.00"} onChange={(e) => setAmount(e.target.value)}
                  className="placeholder:text-muted-foreground/50 w-full bg-transparent text-[26px] leading-9 font-semibold tracking-tight tabular-nums outline-none" />
              </div>
              <div className="shrink-0">
                <label htmlFor="pay-currency" className="sr-only">{t("currency")}</label>
                <input id="pay-currency" value={payInChat ? "INR" : currency} maxLength={3} aria-label={t("currency")} readOnly={payInChat}
                  onChange={(e) => setCurrency(e.target.value.toUpperCase().replace(/[^A-Z]/g, ""))}
                  className="bg-card ring-border/60 h-8 w-16 rounded-full text-center font-mono text-[13px] font-semibold uppercase ring-1 outline-none focus:ring-primary/50" />
              </div>
            </div>
            <div>
              <label htmlFor="pay-description" className={label}>{t("description")}</label>
              <Input id="pay-description" value={description} maxLength={DESCRIPTION_MAX} onChange={(e) => setDescription(e.target.value)}
                className="bg-muted/60 h-9 rounded-xl border-transparent text-[13px]" />
            </div>
            <div>
              <span id="pay-expiry" className={label}>{t("expiry")}</span>
              <div role="radiogroup" aria-labelledby="pay-expiry" className="bg-muted grid grid-cols-2 gap-0.5 rounded-xl p-1 sm:grid-cols-4">
                {EXPIRY_CHOICES.map((c) => (
                  <button key={c} type="button" role="radio" aria-checked={expiry === c} onClick={() => setExpiry(c)}
                    className={cn("h-8 min-w-0 truncate rounded-lg px-2 text-[12px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                      expiry === c ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}>
                    {t(`expiry_${c}`)}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
        {/* The message as the customer sees it: the text, then the payment link under it. */}
        <div>
          <label htmlFor="pay-message" className={label}>{t("message", { max: MESSAGE_MAX })}</label>
          <div className="bg-muted/60 rounded-2xl p-2">
            <div className="bg-card ring-border/60 focus-within:ring-primary/35 rounded-xl px-3 pt-2 pb-2.5 ring-1 transition-shadow">
              <textarea id="pay-message" value={message} maxLength={MESSAGE_MAX} rows={2} onChange={(e) => setMessage(e.target.value)}
                className="field-sizing-content max-h-32 min-h-10 w-full resize-none bg-transparent text-[13px] leading-5 outline-none" />
              {payInChat ? (
                <p className="text-primary flex items-center justify-center gap-1.5 border-t border-current/15 pt-1.5 text-[12px] font-medium" aria-hidden>
                  <CreditCard className="size-3.5" />
                  {t("reviewAndPay")}
                </p>
              ) : (
                <p className="text-primary flex items-center gap-1.5 text-[12px] font-medium" aria-hidden>
                  <Link2 className="size-3.5" />
                  {link?.short_url ?? "rzp.io/…"}
                </p>
              )}
            </div>
          </div>
          <p className="text-muted-foreground px-1 pt-1 text-[11px] leading-4">{t("windowHelp")}</p>
          {payInChat && payUncertain && <p className="px-1 pt-1 text-[12px] text-amber-600 dark:text-amber-400">{t("payInChatUncertain")}</p>}
        </div>
        <DialogFooter>
          {payInChat && payUncertain ? (
            <Button className="rounded-full" variant="outline" onClick={() => onOpenChange(false)}>{t("close")}</Button>
          ) : (
            <Button className="rounded-full" onClick={() => void (link ? resend() : payInChat ? sendPayInChat() : create())} disabled={!ready}>
              {busy ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4 rtl:-scale-x-100" />}
              {link ? t("sendAgain") : t("send")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
