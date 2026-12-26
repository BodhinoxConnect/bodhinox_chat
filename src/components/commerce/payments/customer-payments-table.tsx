"use client";

/**
 * Money customers paid (gateway payments verified with Razorpay, and
 * staff-recorded offline payments), newest first, with their refunds.
 * Admins refund from here. With `orderId` it is the order detail's
 * payments panel (OrderPaymentsPanel).
 */

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { Loader2, RefreshCw, Undo2, Wallet } from "lucide-react";

import { useCan } from "@/hooks/use-can";
import { useFeature } from "@/hooks/use-feature";
import { cn } from "@/lib/utils";
import { AreaLink } from "@/components/auth/area-link";
import { StateBadge } from "@/components/commerce/orders/state-badge";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatMoney } from "@/lib/format/money";
import { listCustomerPayments, listRefunds, refundAction, type CustomerPaymentItem, type CustomerRefundItem } from "./customer-payments-api";
import { RefundDialog } from "./refund-dialog";
import { PageLoading } from "@/components/ui/page-loading";
import { EmptyState } from "@/components/ui/empty-state";

const SETTLEMENT_TONE = { settled: "ok", pending: "neutral", exception: "bad", unattached: "warn" } as const;
const REFUND_TONE = { processed: "ok", pending: "neutral", requested: "neutral", sending: "neutral", unknown: "bad", failed: "bad" } as const;

export function CustomerPaymentsTable({ orderId, restockByDefault = false, paidMinor }: { orderId?: string; restockByDefault?: boolean; /** What the order already says was paid. */ paidMinor?: number }) {
  const t = useTranslations("Payments.customer");
  const tr = useTranslations("Payments.refunds");
  const confirm = useConfirm();
  const format = useFormatter();
  const locale = useLocale();
  const isAdmin = useCan("edit-settings");
  const canRefund = useFeature("commerce.refunds") && isAdmin;
  const [payments, setPayments] = useState<CustomerPaymentItem[]>([]);
  const [refunds, setRefunds] = useState<CustomerRefundItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refunding, setRefunding] = useState<CustomerPaymentItem | null>(null);
  const [working, setWorking] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [p, r] = await Promise.all([listCustomerPayments({ orderId }, t("loadFailed")), listRefunds({ orderId }, t("loadFailed"))]);
      setPayments(p);
      setRefunds(r);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [orderId, t]);

  useEffect(() => { void load(); }, [load]);

  const act = async (refund: CustomerRefundItem, action: "reconcile" | "retry") => {
    if (action === "retry" && !(await confirm({ title: tr("retryConfirm"), confirmLabel: tr("retry") }))) return;
    setWorking(refund.id);
    try {
      await refundAction(refund.id, action, tr("actionFailed"));
      toast.success(action === "retry" ? tr("retried") : tr("reconciled"));
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : tr("actionFailed"));
    } finally {
      setWorking(null);
    }
  };

  const date = (iso: string | null) => (iso ? format.dateTime(new Date(iso), { dateStyle: "medium", timeStyle: "short" }) : "—");

  const paymentBadge = (p: CustomerPaymentItem) => (
    <StateBadge tone={p.status === "captured" ? SETTLEMENT_TONE[p.settlement] : "neutral"}>
      {p.status === "captured" ? t(`settlements.${p.settlement}`) : t(`statuses.${p.status}`)}
    </StateBadge>
  );
  const refundButton = (p: CustomerPaymentItem) => canRefund && p.refundable_minor > 0 && (
    <Button variant="ghost" size="sm" className="max-sm:min-h-11" onClick={() => setRefunding(p)} >
      <Undo2 className="h-4 w-4" /> {tr("refund")}
    </Button>
  );
  const refundActions = (r: CustomerRefundItem) => (
    <div className="flex justify-end gap-1">
      {isAdmin && (r.status === "unknown" || r.status === "pending" || r.status === "sending") && (
        <Button variant="ghost" size="sm" className="max-sm:min-h-11" disabled={working === r.id} onClick={() => void act(r, "reconcile")} title={tr("reconcile")} aria-label={tr("reconcile")}>
          {working === r.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
        </Button>
      )}
      {canRefund && r.status === "failed" && r.source === "bodhinox" && (
        <Button variant="outline" size="sm" className="max-sm:min-h-11" disabled={working === r.id} onClick={() => void act(r, "retry")}>{tr("retry")}</Button>
      )}
    </div>
  );
  const phoneRow = orderId ? "flex items-center gap-2 py-2.5" : "flex items-center gap-2 py-2.5 pl-3.5 pr-1.5";

  if (loading) return <PageLoading rows={3} />;

  return (
    <div className="space-y-6">
      <div className={cn(!orderId && "overflow-x-auto rounded-xl border border-border bg-card")}>
        {payments.length === 0 ? orderId ? (
          <p className="text-sm text-muted-foreground">{t("empty")}</p>
        ) : (
          <EmptyState icon={Wallet} title={t("empty")} />
        ) : (
          <>
          {/* Phones: the amount and where it came from, then its state and date. */}
          <ul className={cn("divide-y divide-border", !orderId && "sm:hidden")} data-support-redact="">
            {payments.map((p) => (
              <li key={p.id} className={phoneRow}>
                <div className="min-w-0 flex-1 space-y-1">
                  {/* One payment of the whole amount: the order's Paid line already says how much. */}
                  <p className={cn("truncate text-sm", payments.length === 1 && p.amount_minor === paidMinor && p.refunded_minor === 0 && "sr-only")}>
                    <span className="font-semibold tabular-nums text-foreground">{formatMoney(p.amount_minor, p.currency, { locale })}</span>
                    {p.refunded_minor > 0 && <span className="text-muted-foreground"> · {t("refunded", { amount: formatMoney(p.refunded_minor, p.currency, { locale }) })}</span>}
                  </p>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                    {paymentBadge(p)}
                    <span>{date(p.captured_at ?? p.created_at)}</span>
                    {orderId && (p.source === "offline"
                      ? <span className="wrap-break-word">{t("offline", { method: t(`methods.${p.method ?? "other"}`) })}{p.offline_reference ? ` · ${p.offline_reference}` : ""}</span>
                      : <span className="font-mono break-all">{p.provider_payment_id}</span>)}
                    {!orderId && (p.order_id ? <Link href={`/commerce/orders/${p.order_id}`} className="inline-flex min-h-11 items-center text-primary hover:underline">{t("order")}</Link>
                      : p.appointment_id ? <AreaLink href={`/appointments?id=${p.appointment_id}`} className="inline-flex min-h-11 items-center text-primary hover:underline">{t("appointment")}</AreaLink> : null)}
                  </div>
                </div>
                {refundButton(p)}
              </li>
            ))}
          </ul>
          <div className={orderId ? "hidden" : "hidden sm:block"}>
          <Table className="[&_td]:px-3.5 [&_td]:py-2.5">
            <TableHeader className="bg-muted [&_th]:h-9 [&_th]:px-3.5 [&_th]:text-xs [&_th]:font-semibold [&_th]:text-muted-foreground">
              <TableRow>
                <TableHead>{t("colDate")}</TableHead>
                <TableHead>{t("colAmount")}</TableHead>
                <TableHead>{t("colSource")}</TableHead>
                <TableHead>{t("colSettlement")}</TableHead>
                {!orderId && <TableHead>{t("colFor")}</TableHead>}
                <TableHead><span className="sr-only">{t("colActions")}</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody data-support-redact="">
              {payments.map((p) => (
                <TableRow key={p.id}>
                  <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{date(p.captured_at ?? p.created_at)}</TableCell>
                  <TableCell className="whitespace-nowrap font-medium">
                    {formatMoney(p.amount_minor, p.currency, { locale })}
                    {p.refunded_minor > 0 && (
                      <span className="block text-xs text-muted-foreground">{t("refunded", { amount: formatMoney(p.refunded_minor, p.currency, { locale }) })}</span>
                    )}
                  </TableCell>
                  <TableCell className="text-xs">
                    {p.source === "offline"
                      ? <span>{t("offline", { method: t(`methods.${p.method ?? "other"}`) })}{p.offline_reference ? ` · ${p.offline_reference}` : ""}</span>
                      : <span className="block max-w-36 truncate font-mono" title={p.provider_payment_id ?? undefined}>{p.provider_payment_id}</span>}
                  </TableCell>
                  <TableCell>{paymentBadge(p)}</TableCell>
                  {!orderId && (
                    <TableCell className="text-xs">
                      {p.order_id ? <Link href={`/commerce/orders/${p.order_id}`} className="-my-1 inline-flex min-h-6 items-center text-primary hover:underline">{t("order")}</Link>
                        : p.appointment_id ? <AreaLink href={`/appointments?id=${p.appointment_id}`} className="-my-1 inline-flex min-h-6 items-center text-primary hover:underline">{t("appointment")}</AreaLink> : <span className="text-muted-foreground">{t("link")}</span>}
                    </TableCell>
                  )}
                  <TableCell className="text-right">{refundButton(p)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          </div>
          </>
        )}
      </div>

      {refunds.length > 0 && (
        <div>
          <h3 className="mb-2 text-sm font-semibold">{tr("heading")}</h3>
          <div className={cn(!orderId && "overflow-x-auto rounded-xl border border-border bg-card")}>
            <ul className={cn("divide-y divide-border", !orderId && "sm:hidden")} data-support-redact="">
              {refunds.map((r) => (
                <li key={r.id} className={phoneRow}>
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="truncate text-sm">
                      <span className="font-semibold tabular-nums text-foreground">{formatMoney(r.amount_minor, r.currency, { locale })}</span>
                      <span className="text-muted-foreground"> · {r.source === "external" ? tr("external") : tr(`reasons.${r.reason_code}`)}</span>
                    </p>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                      <StateBadge tone={REFUND_TONE[r.status]}>{tr(`statuses.${r.status}`)}</StateBadge>
                      <span>{date(r.processed_at ?? r.created_at)}</span>
                    </div>
                  </div>
                  {refundActions(r)}
                </li>
              ))}
            </ul>
            <div className={orderId ? "hidden" : "hidden sm:block"}>
            <Table className="[&_td]:px-3.5 [&_td]:py-2.5">
              <TableHeader className="bg-muted [&_th]:h-9 [&_th]:px-3.5 [&_th]:text-xs [&_th]:font-semibold [&_th]:text-muted-foreground">
                <TableRow>
                  <TableHead>{t("colDate")}</TableHead>
                  <TableHead>{t("colAmount")}</TableHead>
                  <TableHead>{tr("colReason")}</TableHead>
                  <TableHead>{tr("colStatus")}</TableHead>
                  <TableHead><span className="sr-only">{t("colActions")}</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody data-support-redact="">
                {refunds.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{date(r.processed_at ?? r.created_at)}</TableCell>
                    <TableCell className="whitespace-nowrap font-medium">{formatMoney(r.amount_minor, r.currency, { locale })}</TableCell>
                    <TableCell className="text-xs">
                      {r.source === "external" ? tr("external") : tr(`reasons.${r.reason_code}`)}
                      {r.restock && <span className="block text-muted-foreground">{tr("restocks")}</span>}
                    </TableCell>
                    <TableCell>
                      <StateBadge tone={REFUND_TONE[r.status]}>{tr(`statuses.${r.status}`)}</StateBadge>
                      {r.status === "failed" && r.failure_code === "absent" && <span className="block text-xs text-muted-foreground">{tr("absent")}</span>}
                    </TableCell>
                    <TableCell className="text-right">{refundActions(r)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            </div>
          </div>
        </div>
      )}

      <RefundDialog payment={refunding} open={refunding !== null} onOpenChange={(open) => !open && setRefunding(null)}
        defaultRestock={restockByDefault} onRequested={() => void load()} />
    </div>
  );
}

/** The order detail's payments and refunds panel (mounted by the order page). */
export function OrderPaymentsPanel({ orderId, dispatched, paidMinor }: { orderId: string; dispatched: boolean; paidMinor: number }) {
  return <CustomerPaymentsTable orderId={orderId} restockByDefault={!dispatched} paidMinor={paidMinor} />;
}
