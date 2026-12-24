"use client";

/**
 * Inbox bubble for a WhatsApp Pay request (an order_details "Review and pay"
 * message we sent): the text, the items, the total in INR and a status chip.
 * The chip follows interactive_payload.status, which only the worker changes
 * (v2.1-b, from verified payment events); a waiting request past its expiry
 * shows 'expired'. The "Review and pay" row is what the customer sees; it is
 * not a control here.
 */

import { CreditCard } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";

import { Badge } from "@/components/ui/badge";
import { formatMoney } from "@/lib/format/money";
import { cn } from "@/lib/utils";

export type PayChip = "waiting" | "paid" | "failed" | "cancelled" | "expired";
const CHIPS: readonly PayChip[] = ["waiting", "paid", "failed", "cancelled", "expired"];

export interface WhatsAppPayView {
  request_id: string;
  body: string;
  total_minor: number;
  items: Array<{ name: string; quantity: number; amount_minor: number }>;
  status: PayChip;
  expires_at: string | null;
}

const MAX_LINES = 6;

/** The pay request stored on a message, or null for any other interactive payload. */
export function whatsAppPayFromPayload(payload: unknown): WhatsAppPayView | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  if (p.kind !== "whatsapp_pay") return null;
  if (typeof p.request_id !== "string" || typeof p.body !== "string") return null;
  if (typeof p.total_minor !== "number" || !Number.isFinite(p.total_minor)) return null;
  if (!Array.isArray(p.items)) return null;
  const items = p.items.filter((item): item is { name: string; quantity: number; amount_minor: number } =>
    Boolean(item) && typeof item === "object" && typeof (item as { name?: unknown }).name === "string"
    && typeof (item as { quantity?: unknown }).quantity === "number" && typeof (item as { amount_minor?: unknown }).amount_minor === "number");
  const status = CHIPS.includes(p.status as PayChip) ? (p.status as PayChip) : "waiting";
  const expires = typeof p.expires_at === "string" ? p.expires_at : null;
  return { request_id: p.request_id, body: p.body, total_minor: p.total_minor, items, status, expires_at: expires };
}

/** The chip to show: the stored status, except a waiting request past its expiry reads 'expired'. */
export function payChip(view: Pick<WhatsAppPayView, "status" | "expires_at">, now = Date.now()): PayChip {
  if (view.status === "waiting" && view.expires_at) {
    const at = new Date(view.expires_at).getTime();
    if (Number.isFinite(at) && at <= now) return "expired";
  }
  return view.status;
}

const CHIP_CLASS: Record<PayChip, string> = {
  waiting: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  paid: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  failed: "bg-red-500/15 text-red-700 dark:text-red-300",
  cancelled: "bg-muted text-muted-foreground",
  expired: "bg-muted text-muted-foreground",
};

export function WhatsAppPayBubble({ payload, now }: { payload: WhatsAppPayView; now?: number }) {
  const t = useTranslations("Inbox.whatsappPay");
  const locale = useLocale();
  const money = (minor: number) => formatMoney(minor, "INR", { locale });
  const chip = payChip(payload, now);
  const hidden = payload.items.length - MAX_LINES;
  return (
    <div className="flex min-w-48 flex-col gap-1.5" data-whatsapp-pay={payload.request_id}>
      <span className="text-muted-foreground inline-flex items-center justify-between gap-2 text-[11px] font-medium">
        <span className="inline-flex items-center gap-1">
          <CreditCard className="h-3 w-3" />
          {t("title")}
        </span>
        <Badge variant="secondary" className={cn(CHIP_CLASS[chip])} data-chip={chip}>{t(`status_${chip}`)}</Badge>
      </span>
      <p className="customer-text text-sm break-words whitespace-pre-wrap">{payload.body}</p>
      <ul className="space-y-0.5 text-sm">
        {payload.items.slice(0, MAX_LINES).map((item, i) => (
          <li key={`${item.name}-${i}`} className="flex justify-between gap-3">
            <span className="min-w-0 break-words">{item.name} × {item.quantity}</span>
            <span className="shrink-0 tabular-nums">{money(item.amount_minor * item.quantity)}</span>
          </li>
        ))}
      </ul>
      {hidden > 0 && <p className="text-muted-foreground text-xs">+{hidden}</p>}
      <div className="flex justify-between gap-3 border-t border-current/15 pt-1 text-sm font-semibold">
        <span>{t("total")}</span>
        <span className="tabular-nums">{money(payload.total_minor)}</span>
      </div>
      <div className="text-primary border-t border-current/15 pt-1 text-center text-sm font-medium" aria-hidden>
        {t("reviewAndPay")}
      </div>
    </div>
  );
}
