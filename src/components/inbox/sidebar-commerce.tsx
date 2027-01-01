'use client';

// The chat side panel's Orders, Payments and Deals: the newest few of each with
// a count and "See all" (the contact's profile), every row opening its record.
// Data comes from GET /api/contacts/[id]/summary in one round trip; orders and
// payments are null for a viewer, and their blocks are then left out. Above them, while the answer has it
// (CONTACT_TOOLS_ENABLED), how active the contact is.
import { orderRef } from '@/lib/commerce/order-state';
import { isStoreOrderSource } from '@/lib/commerce/store-order';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { Activity, CreditCard, Gift, Handshake, ShoppingBag, type LucideIcon } from 'lucide-react';
import { ActivityPill, ActivityStatsBlock } from '@/components/contacts/activity-stats';
import { ShopStatsBlock } from '@/components/contacts/shop-stats';
import { PanelIcon } from '@/components/inbox/panel-icon';
import type { PanelTone } from '@/components/inbox/panel-icon';
import { PanelCard, PanelRow, PanelSeeAll, StatusPill, tidyMoney, type PillTone } from '@/components/inbox/panel-records';

import { formatMoney } from '@/lib/format/money';
import type { ContactCommerceSummary } from '@/lib/contacts/commerce-summary';
import { authFetch } from '@/lib/auth/client';

export async function loadContactSummary(contactId: string): Promise<ContactCommerceSummary> {
  const res = await authFetch(`/api/contacts/${encodeURIComponent(contactId)}/summary`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`summary ${res.status}`);
  return (await res.json()) as ContactCommerceSummary;
}

const SUMMARY = 'studio-sec-summary flex h-9 cursor-pointer list-none items-center gap-2 text-[13px] font-semibold';
const COUNT = 'bg-muted text-muted-foreground rounded-full px-1.5 text-[11px] font-semibold tabular-nums';

function Section({ title, count, empty, seeAll, icon, tone, lead, children }: {
  title: string; count: number; empty: string; seeAll: string; icon: LucideIcon; tone: PanelTone;
  /** Above the list (Orders: the shop figures; Deals: the lead stage picker). */
  lead?: React.ReactNode;
  children: React.ReactNode;
}) {
  const t = useTranslations('Inbox.sidebar');
  return (
    <details>
      <summary className={SUMMARY}>
        <PanelIcon icon={icon} tone={tone} />
        <h3>{title}</h3>
        {count > 0 && <span className={COUNT}>{count}</span>}
      </summary>
      {lead}
      {count > 0 ? (
        <PanelCard>
          {children}
          {/* The panel shows the newest few; the profile lists them all. */}
          <PanelSeeAll href={seeAll}>{t('seeAll', { count })}</PanelSeeAll>
        </PanelCard>
      ) : (
        <p className="text-muted-foreground text-xs">{empty}</p>
      )}
    </details>
  );
}

const ORDER_TONE: Record<string, PillTone> = {
  paid: 'green', fulfilled: 'green', delivered: 'green', completed: 'green',
  dispatched: 'blue', shipped: 'blue', partially_shipped: 'blue',
  awaiting_payment: 'amber', payment_review: 'amber', new: 'amber', confirmed: 'amber', pending: 'amber',
  cancelled: 'grey', expired: 'grey', refunded: 'grey',
  failed: 'red',
};
const PAY_TONE: Record<string, PillTone> = { captured: 'green', paid: 'green', authorized: 'amber', pending: 'amber', created: 'amber', failed: 'red', refunded: 'grey' };

export function SidebarCommerce({ contactId, summary, stagePicker }: { contactId: string; summary: ContactCommerceSummary; /** The open deal's stage picker, shown at the top of Deals. */ stagePicker?: React.ReactNode }) {
  const t = useTranslations('Inbox.sidebar');
  const tOrder = useTranslations('Commerce.orders.statuses');
  const tSource = useTranslations('Commerce.orders.sources');
  const tPay = useTranslations('Payments.customer.statuses');
  const tDeal = useTranslations('Pipelines.card');
  const tActivity = useTranslations('Contacts.activity');
  const locale = useLocale();
  const format = useFormatter();
  const profile = `/contacts/${encodeURIComponent(contactId)}`;
  const money = (minor: number, currency: string) => {
    return formatMoney(minor, currency, { locale });
  };
  const dealValue = (value: number, currency: string | null) => {
    try {
      return currency ? format.number(value, { style: 'currency', currency }) : format.number(value);
    } catch {
      return `${currency ?? ''} ${value}`.trim();
    }
  };
  const date = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'medium' });
  return (
    <>
      {summary.activity !== undefined && (
        <details data-support-area="inbox.contact-sidebar.activity">
          <summary className={SUMMARY}>
            <PanelIcon icon={Activity} tone="blue" />
            <h3>{tActivity('title')}</h3>
            {summary.activity && <span className="ms-auto flex min-w-0"><ActivityPill stats={summary.activity} /></span>}
          </summary>
          <ActivityStatsBlock stats={summary.activity} period />
        </details>
      )}
      {summary.orders && (
        <Section icon={ShoppingBag} tone="orange" lead={<ShopStatsBlock stats={summary.shop_stats} />} title={t('orders')} count={summary.orders.count} empty={t('emptyOrders')} seeAll={`${profile}#ct-orders`}>
          {summary.orders.items.map((o) => (
            <PanelRow
              key={o.id}
              href={`/commerce/orders/${encodeURIComponent(o.id)}`}
              title={t('orderRef', { ref: orderRef(o) })}
              amount={tidyMoney(money(o.total_minor, o.currency))}
              pill={<StatusPill tone={ORDER_TONE[o.status] ?? 'grey'}>{tOrder.has(o.status) ? tOrder(o.status) : o.status}</StatusPill>}
              meta={isStoreOrderSource(o.source) ? `${date(o.created_at)} · ${tSource(o.source)}` : date(o.created_at)}
            />
          ))}
        </Section>
      )}
      {summary.picks && (
        <details data-support-area="inbox.contact-sidebar.product-picks">
          <summary className={SUMMARY}>
            <PanelIcon icon={Gift} tone="pink" />
            <h3>{t('picks')}</h3>
          </summary>
          {summary.picks.length > 0 ? (
            <PanelCard>
              {summary.picks.map((p) => <li key={p.id} className="text-foreground px-3 py-2.5 text-[13px] font-medium break-words">{p.name}</li>)}
            </PanelCard>
          ) : (
            <p className="text-muted-foreground text-xs">{t('emptyPicks')}</p>
          )}
        </details>
      )}
      {summary.payments && (
        <Section icon={CreditCard} tone="green" title={t('payments')} count={summary.payments.count} empty={t('emptyPayments')} seeAll={`${profile}#ct-payments`}>
          {summary.payments.items.map((p) => (
            <PanelRow
              key={p.id}
              // A payment has no page of its own: it opens its order, else the payments list.
              href={p.order_id ? `/commerce/orders/${encodeURIComponent(p.order_id)}` : '/commerce/payments'}
              title={tidyMoney(money(p.amount_minor, p.currency))}
              pill={<StatusPill tone={PAY_TONE[p.status] ?? 'grey'}>{tPay.has(p.status) ? tPay(p.status) : p.status}</StatusPill>}
              meta={date(p.created_at)}
            />
          ))}
        </Section>
      )}
      {summary.deals && <Section icon={Handshake} tone="violet" lead={stagePicker} title={t('deals')} count={summary.deals.count} empty={t('emptyDeals')} seeAll={`${profile}#ct-deals`}>
        {summary.deals.items.map((d) => (
          <PanelRow
            key={d.id}
            href={`/pipelines?deal=${encodeURIComponent(d.id)}`}
            title={d.title}
            amount={tidyMoney(dealValue(d.value, d.currency))}
            pill={
              <StatusPill tone={d.status === 'won' ? 'green' : d.status === 'lost' ? 'red' : 'violet'}>
                {d.status === 'won' || d.status === 'lost' ? tDeal(d.status) : d.stage_name}
              </StatusPill>
            }
          />
        ))}
      </Section>}
    </>
  );
}
