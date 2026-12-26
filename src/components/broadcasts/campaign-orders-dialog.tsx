'use client';

// The orders behind a campaign's order count (v3.1-c): GET /api/broadcasts/[id]/orders, newest first, each row linking
// to the order. The rule is in src/lib/broadcasts/attribution.ts, so the list always matches the number;
// an order shows its total less refunds, as the campaign's revenue counts it.

import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { AreaLink } from '@/components/auth/area-link';
import { StateBadge } from '@/components/commerce/orders/state-badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { InlineError } from '@/components/ui/inline-error';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { fetchCampaignOrders, type CampaignOrder } from '@/lib/broadcasts/campaign-client';
import { orderRef, STATE_LABELS, STATUS_TONE } from '@/lib/commerce/order-state';
import { formatMoney } from '@/lib/format/money';

export function CampaignOrdersDialog({ campaign, open, onOpenChange }: {
  campaign: { id: string; name: string };
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('Broadcasts.detail.sales');
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-support-area="campaigns.broadcast-detail.orders" className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t('ordersTitle')}</DialogTitle>
          <DialogDescription>{campaign.name}</DialogDescription>
        </DialogHeader>
        {open && <OrderRows id={campaign.id} />}
      </DialogContent>
    </Dialog>
  );
}

function OrderRows({ id }: { id: string }) {
  const t = useTranslations('Broadcasts.detail.sales');
  const tStatus = useTranslations(STATE_LABELS.status);
  const tOrders = useTranslations('Commerce.orders');
  const { formatDate } = useWorkspaceTime();
  const [orders, setOrders] = useState<CampaignOrder[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [capped, setCapped] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (after: string | null, live: () => boolean = () => true) => {
    setBusy(true);
    setFailed(false);
    try {
      const page = await fetchCampaignOrders(id, after);
      if (!live()) return;
      // An order paid between two pages cannot show twice.
      setOrders((now) => {
        const kept = after && now ? now : [];
        const seen = new Set(kept.map((order) => order.id));
        return [...kept, ...page.orders.filter((order) => !seen.has(order.id))];
      });
      setCursor(page.next_cursor);
      setCapped(page.capped);
    } catch {
      if (live()) setFailed(true);
    } finally {
      if (live()) setBusy(false);
    }
  }, [id]);

  useEffect(() => {
    let live = true;
    void load(null, () => live);
    return () => { live = false; };
  }, [load]);

  if (failed && !orders) return <InlineError message={t('loadFailed')} onRetry={() => void load(null)} />;
  if (!orders) return <div className="flex justify-center py-10"><Loader2 className="size-5 animate-spin text-muted-foreground" aria-hidden /></div>;
  if (!orders.length) return <p className="py-8 text-center text-sm text-muted-foreground">{t('ordersEmpty')}</p>;
  return (
    <div className="space-y-3">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t('columns.order')}</TableHead>
            <TableHead>{t('columns.customer')}</TableHead>
            <TableHead>{t('columns.date')}</TableHead>
            <TableHead>{t('columns.status')}</TableHead>
            <TableHead className="text-right">{t('columns.total')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {orders.map((order) => {
            const total = order.total_minor ?? order.subtotal_minor ?? 0;
            return (
            <TableRow key={order.id}>
              <TableCell>
                <AreaLink href={`/commerce/orders/${order.id}`} className="rounded-sm font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">
                  {orderRef(order)}
                </AreaLink>
              </TableCell>
              <TableCell className="max-w-48 truncate">{order.contact?.name || order.contact?.phone || tOrders('unknownCustomer')}</TableCell>
              <TableCell className="whitespace-nowrap text-muted-foreground">{formatDate(order.created_at)}</TableCell>
              <TableCell><StateBadge tone={STATUS_TONE[order.status]}>{tStatus(order.status)}</StateBadge></TableCell>
              <TableCell className="text-right tabular-nums">
                {formatMoney(order.net_minor, order.currency)}
                {order.net_minor < total && (
                  <span className="block text-xs text-muted-foreground">{t('beforeRefunds', { amount: formatMoney(total, order.currency) })}</span>
                )}
              </TableCell>
            </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {failed && <p role="alert" className="text-center text-sm text-red-600 dark:text-red-400">{t('loadFailed')}</p>}
      {cursor && (
        <div className="flex justify-center">
          <Button variant="outline" disabled={busy} onClick={() => void load(cursor)}>
            {busy && <Loader2 className="animate-spin" />}
            {t('loadMore')}
          </Button>
        </div>
      )}
      {capped && <p className="text-xs text-muted-foreground">{t('ordersCapped')}</p>}
    </div>
  );
}
