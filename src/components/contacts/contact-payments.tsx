'use client';

// The contact profile's Payments card: money this contact paid (through their
// orders, payment links or appointments), newest first, ten per page from
// GET /api/contacts/[id]/payments. Agents and above (the page leaves it out
// for a viewer). A payment opens its order, else the payments list.
import { useCallback, useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';

import { Button } from '@/components/ui/button';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { TablePagination } from '@/components/ui/table-pagination';
import { authFetch } from '@/lib/auth/client';
import { formatMoney } from '@/lib/format/money';
import type { SummaryPayment } from '@/lib/contacts/commerce-summary';
import { formatDay } from './format';
import { EmptyLine, ProfileSection } from './profile-section';

interface PaymentsPage {
  total: number;
  pageSize: number;
  payments: SummaryPayment[];
}

export function ContactPayments({ contactId }: { contactId: string }) {
  const t = useTranslations('Contacts.redesign.profile');
  const tp = useTranslations('Contacts.page');
  const tPay = useTranslations('Payments.customer.statuses');
  const locale = useLocale();
  const { timeZone } = useWorkspaceTime();
  const [page, setPage] = useState(0);
  const [result, setResult] = useState<PaymentsPage | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async (target: number) => {
    setFailed(false);
    try {
      const res = await authFetch(`/api/contacts/${encodeURIComponent(contactId)}/payments?page=${target}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      setResult((await res.json()) as PaymentsPage);
    } catch {
      setFailed(true);
    }
  }, [contactId]);

  useEffect(() => {
    // Fetches on page change; state is set after the response arrives.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load(page);
  }, [load, page]);

  const money = (minor: number, currency: string) => {
    return formatMoney(minor, currency, { locale });
  };
  const totalPages = result ? Math.max(1, Math.ceil(result.total / result.pageSize)) : 1;

  return (
    <ProfileSection id="ct-payments" title={t('payments')} area="contacts.profile.payments">
      {failed ? (
        <div role="alert" className="px-4 py-3 text-[13px] text-muted-foreground">
          {t('paymentsFailed')}{' '}
          <Button variant="link" size="sm" className="h-auto p-0" onClick={() => void load(page)}>{t('retry')}</Button>
        </div>
      ) : !result ? (
        <div aria-hidden className="space-y-2 px-4 py-3">
          <div className="h-10 animate-pulse rounded-lg bg-muted" />
          <div className="h-10 animate-pulse rounded-lg bg-muted" />
        </div>
      ) : result.total === 0 ? (
        <EmptyLine>{t('noPayments')}</EmptyLine>
      ) : (
        <>
          {result.payments.map((p) => (
            <GroupedListRow key={p.id} href={p.order_id ? `/commerce/orders/${encodeURIComponent(p.order_id)}` : '/commerce/payments'}
              title={tPay.has(p.status) ? tPay(p.status) : p.status} subtitle={formatDay(p.created_at, locale, timeZone)}
              trailing={<span className="tabular-nums text-foreground">{money(p.amount_minor, p.currency)}</span>} />
          ))}
          {totalPages > 1 && (
            <TablePagination
              className="border-t border-separator"
              page={page}
              totalPages={totalPages}
              onPageChange={setPage}
              summary={tp('showingPagination', {
                start: page * result.pageSize + 1,
                end: Math.min((page + 1) * result.pageSize, result.total),
                total: result.total,
              })}
              labels={{
                nav: tp('paginationLabel'),
                previous: tp('previousPage'),
                next: tp('nextPage'),
                page: (n) => tp('goToPage', { page: n }),
              }}
            />
          )}
        </>
      )}
    </ProfileSection>
  );
}
