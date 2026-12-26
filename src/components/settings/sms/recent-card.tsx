'use client';

// The newest 50 SMS: state, and a plain reason where one did not arrive. The number and the text are never here.
import Link from 'next/link';
import { RotateCw } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useFormatter } from '@/lib/format/use-formatter';
import type { SmsMessageDto } from '@/lib/sms/send';
import type { SmsStatus } from '@/lib/sms/types';
import { cn } from '@/lib/utils';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup } from '../settings-row';
import { NEEDS_REVIEW_PATH } from './test-sms';

const VARIANT: Record<SmsStatus, 'secondary' | 'outline' | 'destructive'> = {
  queued: 'outline', accepted: 'outline', delivered: 'secondary', failed: 'destructive', unclear: 'destructive', skipped: 'outline',
};

export function RecentCard({ messages, onRefresh }: { messages: SmsMessageDto[]; onRefresh: () => void }) {
  const t = useTranslations('Sms.recent');
  const reasons = useTranslations('Sms.reasons');
  const format = useFormatter();
  return (
    <SettingsGroup title={t('title')} footer={t('footer')} action={
      <Button type="button" size="sm" variant="ghost" className="min-h-11 sm:min-h-8" onClick={onRefresh}><RotateCw className="size-4" aria-hidden />{t('refresh')}</Button>}>
      {!messages.length && <SettingsBlock><p className="text-sm text-muted-foreground">{t('none')}</p></SettingsBlock>}
      {messages.length > 0 && (
        <ul>
          {messages.map((m) => (
            <li key={m.id} className={cn(SETTINGS_ROW_HAIRLINE, 'space-y-1 px-4 py-3')}>
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <span className="min-w-0 break-words text-sm font-medium text-foreground">{m.template.name}</span>
                <Badge variant={VARIANT[m.status]}>{t(`statuses.${m.status}`)}</Badge>
              </div>
              <p className="break-words text-xs text-muted-foreground">
                {[t(`sources.${m.source}`), ...(m.contact ? [m.contact.name || t('unnamed')] : []), format.dateTime(new Date(m.created_at), { dateStyle: 'medium', timeStyle: 'short' }),
                  ...(m.parts ? [t('parts', { count: m.parts })] : [])].join(' · ')}
              </p>
              {m.reason_code && m.status !== 'unclear' && <p className="text-xs text-foreground">
                {reasons.has(m.reason_code) ? reasons(m.reason_code) : t('unknownReason')}{m.provider_code ? ` ${t('providerCode', { code: m.provider_code })}` : ''}</p>}
              {m.status === 'unclear' && (
                <p className="text-xs text-foreground">
                  {reasons('outcome_unknown')}{' '}
                  <Link href={NEEDS_REVIEW_PATH} className="font-medium text-primary underline-offset-4 hover:underline">{t('openReview')}</Link>
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </SettingsGroup>
  );
}
