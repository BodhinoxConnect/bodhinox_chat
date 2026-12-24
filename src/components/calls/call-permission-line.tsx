'use client';

// v2.0-c a customer's reply about calls in the chat: the same thin centred grey line as a call. Not a message.
import { Phone } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import type { PermissionEventView } from '@/lib/whatsapp/calling/permissions';

export function CallPermissionLine({ event }: { event: PermissionEventView }) {
  const t = useTranslations('Calls.permission.line');
  const format = useFormatter();
  const sentence = event.kind === 'declined' ? t(event.source === 'automatic' ? 'declinedAuto' : 'declined')
    : event.is_permanent || !event.expires_at ? t('granted')
      : t('grantedUntil', { date: format.dateTime(new Date(event.expires_at), { dateStyle: 'medium' }) });
  return (
    <div data-call-permission-line={event.kind} className="flex items-center gap-2 py-0.5">
      <span aria-hidden className="bg-border h-px flex-1" />
      <span className="text-muted-foreground inline-flex max-w-[75%] min-w-0 items-center gap-1 text-[11px]">
        <Phone aria-hidden className="size-3 shrink-0" />
        <span className="truncate">{sentence} · {format.dateTime(new Date(event.at), { timeStyle: 'short' })}</span>
      </span>
      <span aria-hidden className="bg-border h-px flex-1" />
    </div>
  );
}
