'use client';

// Tax invoices, newest first. Each opens as a printable page (save as PDF from the browser).
// The page is fetched with the access cookie, which lasts 15 minutes, so the
// session is refreshed first: a plain link from a long-open tab would get a 401.

import { ExternalLink } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { toast } from 'sonner';

import { createAuthClient } from '@/lib/auth/client';
import { openInNewTab } from './open-tab';

import { GroupedListRow } from '@/components/ui/grouped-list';
import { formatMajor } from '@/lib/format/money';
import { formatDay, type InvoiceRow } from './types';
import { SettingsBlock, SettingsGroup } from '../settings-row';

export async function viewInvoice(id: string): Promise<'opened' | 'same_tab' | 'signed_out'> {
  const url = `/api/billing/invoices/${encodeURIComponent(id)}?format=html`;
  try {
    const { opened } = await openInNewTab(async () => {
      const { data } = await createAuthClient().getSession();
      if (!data.session) throw new Error('signed_out');
      return url;
    });
    if (opened) return 'opened';
  } catch {
    return 'signed_out';
  }
  // The browser blocked the tab: the invoice is on this site, so open it here.
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- an API document, not a Next.js page
  window.location.assign(url);
  return 'same_tab';
}

export function InvoicesTable({ invoices }: { invoices: InvoiceRow[] }) {
  const t = useTranslations('Billing.invoices');
  const locale = useLocale();
  const { timeZone } = useWorkspaceTime();
  return (
    // The Invoices page's head carries the title. Rows, not a table: every part stays in view on a phone.
    <SettingsGroup>
      {!invoices.length ? (
        <SettingsBlock><p className="text-sm text-muted-foreground">{t('empty')}</p></SettingsBlock>
      ) : invoices.map((inv) => (
        <GroupedListRow
          key={inv.id}
          title={formatDay(inv.issuedAt, locale, timeZone)}
          subtitle={[inv.number, inv.periodStart && `${formatDay(inv.periodStart, locale, timeZone)} – ${formatDay(inv.periodEnd, locale, timeZone)}`].filter(Boolean).join(' · ')}
          trailing={
            <span className="flex items-center gap-3">
              <span className="text-foreground tabular-nums">{formatMajor(inv.totalMinor / 100, inv.currency, { locale })}</span>
              <span className="inline-flex items-center gap-1 text-primary">{t('view')}<ExternalLink aria-hidden className="size-3.5" /></span>
            </span>
          }
          onClick={() => void viewInvoice(inv.id).then((r) => { if (r === 'signed_out') toast.error(t('signedOut')); })}
        />
      ))}
    </SettingsGroup>
  );
}
