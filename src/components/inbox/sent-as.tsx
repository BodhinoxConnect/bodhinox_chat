'use client';

import { useTranslations } from 'next-intl';

import { Bdi } from '@/components/ui/bdi';
import type { Message } from '@/types';

/** A03 (235): the member's name the customer saw above this WhatsApp text. Nothing for a text that did not go out. */
export function SentAs({ message }: { message: Message }) {
  const t = useTranslations('Inbox.bubble');
  const name = message.sender_name;
  if (!name || message.status === 'failed' || message.content_type !== 'text') return null;
  return (
    <span data-sent-as className="text-muted-foreground min-w-0 shrink-[9999] truncate text-[11px]">
      {t.rich('sentAs', { name, bdi: () => <Bdi>{name}</Bdi> })}
    </span>
  );
}
