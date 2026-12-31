'use client';

// Settings → WhatsApp: the list of numbers with their status as a CSV (backlog 370). Made in the
// browser from what GET /api/whatsapp/numbers already sent this member, so it can hold nothing they
// may not see: the phone, quality and limit of a number outside their access arrive as null and stay empty.
// No Meta ids: a spreadsheet rounds numbers of 16 digits.

import { useTranslations } from 'next-intl';
import { Download } from 'lucide-react';
import { downloadCsv } from '@/components/analytics/insights/csv';
import { Button } from '@/components/ui/button';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { ACCOUNT_ISSUE_EVENTS } from '@/lib/whatsapp/account-issue';
import { accountStatusKey, qualityKey, tierText } from './numbers-list';
import { numberLabel, type WhatsAppNumberDto } from './use-whatsapp-numbers';

type T = ReturnType<typeof useTranslations<'whatsappNumbers'>>;

function nameStatus(status: string | null, t: T): string {
  const s = status?.toUpperCase();
  if (!s) return '';
  if (s === 'APPROVED') return t('summary.approved');
  return s.includes('DECLINED') || s.includes('REJECTED') ? t('summary.declined') : t('summary.inReview');
}

function numberStatus(n: WhatsAppNumberDto, t: T): string {
  if (n.removed || n.status !== 'connected') return t('settings.statusDisconnected');
  return n.needs_reconnect ? t('settings.reconnectNeeded') : t('settings.statusConnected');
}

function problem(n: WhatsAppNumberDto, t: T, when: (iso: string) => string): string {
  const issue = n.account_issue;
  if (!issue || !ACCOUNT_ISSUE_EVENTS.has(issue.event)) return '';
  const detail = issue.detail ? ` ${t('settings.metaIssue.detail', { detail: issue.detail })}` : '';
  const until = issue.until ? ` ${t('settings.metaIssue.until', { date: when(issue.until) })}` : '';
  return `${t(`settings.metaIssue.${issue.event}` as 'settings.metaIssue.PAYMENT_ISSUE')}${detail}${until}`;
}

/** `when` writes a time as the page does, in the workspace's zone. */
export function numbersTable(numbers: WhatsAppNumberDto[], t: T, when: (iso: string) => string): { columns: string[]; rows: string[][] } {
  return {
    columns: [
      t('summary.displayName'), t('settings.phoneNumber'), t('defaultBadge'), t('summary.status'), t('summary.quality'), t('summary.limit'),
      t('summary.nameStatus'), t('settings.businessVerification'), t('settings.accountReview'), t('settings.payment'), t('settings.problem'),
    ],
    rows: numbers.map((n) => {
      const hidden = n.accessible === false;
      const payment = n.payment_method_status;
      return [
        numberLabel(n, t),
        n.display_phone_number ?? '',
        n.is_default ? t('defaultBadge') : '',
        numberStatus(n, t),
        hidden ? '' : t(`settings.ratings.${qualityKey(n.quality_rating)}` as 'settings.ratings.GREEN'),
        hidden ? '' : tierText(n.messaging_limit_tier, t),
        nameStatus(n.name_status, t),
        n.business_verification_status ? t(`settings.accountStatus.${accountStatusKey(n.business_verification_status)}`) : '',
        n.account_review_status ? t(`settings.accountStatus.${accountStatusKey(n.account_review_status)}`) : '',
        payment === 'added' || payment === 'missing' ? t(`settings.paymentStatus.${payment}`) : '',
        problem(n, t, when),
      ];
    }),
  };
}

export function NumbersCsvButton({ numbers }: { numbers: WhatsAppNumberDto[] }) {
  const t = useTranslations('whatsappNumbers');
  const { formatWith } = useWorkspaceTime();
  if (numbers.length === 0) return null;
  return (
    <Button
      type="button"
      variant="outline"
      className="min-h-11 sm:min-h-9"
      onClick={() => {
        const { columns, rows } = numbersTable(numbers, t, (iso) => formatWith(iso, { dateStyle: 'medium', timeStyle: 'short' }));
        downloadCsv('whatsapp-numbers', columns, rows);
      }}
    >
      <Download className="hidden size-4 sm:block" aria-hidden />
      {t('settings.downloadCsv')}
    </Button>
  );
}
