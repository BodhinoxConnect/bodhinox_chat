'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Button, buttonVariants } from '@/components/ui/button';
import { useCan } from '@/hooks/use-can';
import { canRetryFailedSend, failureActionFor, isUnclearFailure, messageFailureReason, messengerFailure, refusalText, sendAgainOnce, wasSentAgain } from '@/lib/inbox/message-failure';
import { cn } from '@/lib/utils';
import type { ConversationChannel, Message } from '@/types';

const STEP = 'h-5 px-0 text-[11px]';

/** Under a failed message (v1.3-l): the plain reason, one line of advice, one next step, Meta's own words under Details. */
export function MessageFailure({ message, channel, className, onSendTemplate, onRetry, resent = false }: {
  message: Message;
  channel: ConversationChannel;
  className?: string;
  onSendTemplate?: () => void;
  onRetry?: (message: Message) => void;
  /** A newer copy of this text is in the chat (hasNewerCopy). */
  resent?: boolean;
}) {
  const t = useTranslations('Inbox.bubble');
  const tReason = useTranslations('FailureReasons.reasons');
  const tMessenger = useTranslations('Inbox.messenger');
  const tAction = useTranslations('FailureReasons.actions');
  const canManage = useCan('edit-settings', 'channels');
  const [pressed, setPressed] = useState(() => wasSentAgain(message.id));
  const done = pressed || resent;

  const reason = messageFailureReason(message, channel);
  if (!reason) return null;

  const onMessenger = channel === 'messenger' ? messengerFailure(message) : null;
  const ownWords = onMessenger ? tMessenger(`failure.${onMessenger}`) : refusalText(message, reason);
  const title = ownWords ?? tReason(`${reason.id}.title`);
  // The catalogue's texts for these two send the reader to the campaign or to this chat.
  const advice = reason.id === 'no_code' ? null
    : reason.id === 'outcome_unclear' ? t('failure.unclearAdvice') : tReason(`${reason.id}.advice`);
  const step = failureActionFor(reason, { channel, canSendTemplate: !!onSendTemplate, canManage });
  const retry = !step && onRetry && canRetryFailedSend(message, reason, channel) ? onRetry : null;
  const code = channel === 'whatsapp' && Number.isInteger(message.error_code) ? String(message.error_code) : null;
  const metaText = ownWords ? '' : [message.error_title, message.error_details].filter(Boolean).join(' — ');

  const sendAgain = () => {
    // Once per message: two clicks can arrive before the button is redrawn as disabled.
    if (retry && !done && sendAgainOnce(message, reason, channel, retry)) setPressed(true);
  };

  return (
    <div
      data-failure-reason={reason.id}
      className={cn('text-muted-foreground mt-0.5 flex max-w-72 flex-col items-end text-end text-[11px] leading-tight', className)}
    >
      <p className="text-foreground">{isUnclearFailure(reason) ? title : `${t('notDelivered')}: ${title}`}</p>
      {advice && <p className="mt-0.5">{advice}</p>}
      {step?.kind === 'send_template' && (
        <Button type="button" variant="link" size="xs" className={STEP} onClick={onSendTemplate}>{tAction('send_template')}</Button>
      )}
      {step?.kind === 'external' && (
        <a href={step.href} target="_blank" rel="noopener noreferrer" className={cn(buttonVariants({ variant: 'link', size: 'xs' }), STEP)}>
          {tAction(step.action)}
        </a>
      )}
      {step?.kind === 'internal' && (
        <Link href={step.href} className={cn(buttonVariants({ variant: 'link', size: 'xs' }), STEP)}>{tAction(step.action)}</Link>
      )}
      {retry && (
        <Button type="button" variant="link" size="xs" className={STEP} disabled={done} onClick={sendAgain}>
          {t(done ? 'failure.retried' : 'failure.retry')}
        </Button>
      )}
      {(code || metaText) && (
        <details className="mt-0.5">
          <summary className="cursor-pointer">{t('failure.details')}</summary>
          {code && <p>{t('failure.metaCode', { code })}</p>}
          {metaText && <p className="break-words">{metaText}</p>}
        </details>
      )}
    </div>
  );
}
