"use client";

/** Orders → Abandoned carts: who left what, what it is worth, whether a reminder went out and whether they came back. */
import { useCallback, useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { Loader2, ShoppingCart } from "lucide-react";

import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { authFetch } from "@/lib/auth/client";
import { AreaLink } from "@/components/auth/area-link";
import { StateBadge } from "@/components/commerce/orders/state-badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { InlineError } from "@/components/ui/inline-error";
import { PageHeader } from "@/components/ui/page-header";
import { RowPlaceholders } from "@/components/commerce/orders/list-states";
import { formatMoney } from "@/lib/format/money";
import type { AbandonedPage } from "@/lib/commerce/abandoned-carts";
import { cn } from "@/lib/utils";

async function load(cursor: string | null): Promise<AbandonedPage> {
  const res = await authFetch(`/api/commerce/abandoned-carts${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`abandoned carts ${res.status}`);
  return (await res.json()) as AbandonedPage;
}

export function AbandonedCarts() {
  const t = useTranslations("Commerce.abandoned");
  const locale = useLocale();
  const { formatWith } = useWorkspaceTime();
  const [page, setPage] = useState<AbandonedPage | null>(null);
  const [failed, setFailed] = useState(false);
  const [more, setMore] = useState(false);

  const reload = useCallback(() => {
    load(null).then((p) => { setPage(p); setFailed(false); }).catch(() => setFailed(true));
  }, []);
  useEffect(reload, [reload]);

  async function loadMore() {
    if (!page?.next_cursor) return;
    setMore(true);
    try {
      const next = await load(page.next_cursor);
      setPage({ ...next, carts: [...page.carts, ...next.carts] });
    } catch {
      toast.error(t("loadError"));
    } finally {
      setMore(false);
    }
  }

  return (
    <div className="mx-auto w-full max-w-5xl space-y-5" data-support-area="commerce.abandoned">
      <PageHeader className="mb-0 lg:sr-only" title={t("title")} />
      {failed ? <InlineError message={t("loadError")} onRetry={reload} />
        : !page ? <RowPlaceholders label={t("loading")} />
          : page.carts.length === 0 ? <EmptyState icon={ShoppingCart} title={t("empty")} body={t("emptyBody")} />
            : (
              <ul className="divide-y divide-separator overflow-hidden rounded-2xl border border-border bg-card" data-support-redact="">
                {page.carts.map((cart) => (
                  <li key={cart.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3">
                    <div className="min-w-0 flex-1 basis-60">
                      <p className="flex flex-wrap items-center gap-2">
                        <AreaLink href={`/contacts?contact=${cart.contact.id}`} className="min-w-0 break-words text-sm font-medium hover:underline">
                          {cart.contact.name || cart.contact.phone || t("unknown")}
                        </AreaLink>
                        {cart.recovered && <StateBadge tone="ok">{t("recovered")}</StateBadge>}
                      </p>
                      {cart.contact.name && cart.contact.phone && <p className="text-xs text-muted-foreground" dir="ltr">{cart.contact.phone}</p>}
                      <p className="break-words text-sm text-muted-foreground">
                        {cart.lines.length ? cart.lines.map((l) => `${l.quantity} × ${l.name}`).join(", ") : t("gone")}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {t("started", { date: formatWith(cart.created_at, { dateStyle: "medium", timeStyle: "short" }) })} ·{" "}
                        {cart.reminder === "sent" ? t("reminder.sent", { count: cart.reminders_sent }) : t(`reminder.${cart.reminder}`)}
                      </p>
                    </div>
                    <div className="flex items-center gap-3 sm:flex-row-reverse">
                      {page.currency && <span className="text-sm font-medium tabular-nums">{formatMoney(cart.value_minor, page.currency, { locale })}</span>}
                      {cart.conversation_id && (
                        <AreaLink hide href={`/inbox?c=${encodeURIComponent(cart.conversation_id)}`} className={cn(buttonVariants({ variant: "outline", size: "sm" }), "min-h-11 sm:min-h-8")}>
                          {t("openChat")}
                        </AreaLink>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
      {page?.next_cursor && !failed && (
        <div className="flex justify-center">
          <Button variant="outline" className="min-h-11 sm:min-h-9" disabled={more} onClick={() => void loadMore()}>
            {more && <Loader2 className="size-4 animate-spin" aria-hidden />} {t("loadMore")}
          </Button>
        </div>
      )}
    </div>
  );
}
