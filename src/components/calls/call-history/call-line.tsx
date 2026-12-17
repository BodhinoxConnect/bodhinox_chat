'use client';

// A call in the chat: the same thin centred grey line as an assignment or a resolve. Nothing is stored as a message.
import { PhoneIncoming, PhoneMissed, PhoneOutgoing, type LucideIcon } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import type { CallListItem } from '@/lib/calls/call-list';
import { cn } from '@/lib/utils';
import { CallTranscript } from './call-transcript';
import { callLineKind, callSentence, type CallLineKind } from './format';

const ICONS: Partial<Record<CallLineKind, LucideIcon>> = { missed: PhoneMissed, incoming: PhoneIncoming, outgoing: PhoneOutgoing };

export function CallIcon({ call, className }: { call: CallListItem; className?: string }) {
  const kind = callLineKind(call);
  const Icon = ICONS[kind] ?? (call.direction === 'inbound' ? PhoneIncoming : PhoneOutgoing);
  return <Icon aria-hidden className={cn(className, kind === 'missed' && 'text-red-500')} />;
}

export function CallLine({ call }: { call: CallListItem }) {
  const t = useTranslations('Calls.line');
  const format = useFormatter();
  const line = (
    <div data-call-line={call.status} className="flex items-center gap-2 py-0.5">
      <span aria-hidden className="bg-border h-px flex-1" />
      <span className="text-muted-foreground inline-flex max-w-[75%] min-w-0 items-center gap-1 text-[11px]">
        <CallIcon call={call} className="size-3 shrink-0" />
        <span className="truncate">
          {callSentence(call, t)} · {format.dateTime(new Date(call.started_at), { timeStyle: 'short' })}
        </span>
      </span>
      <span aria-hidden className="bg-border h-px flex-1" />
    </div>
  );
  if (!call.recording?.transcript) return line;
  return <>{line}<div className="mx-auto flex w-full max-w-md justify-center"><CallTranscript call={call} /></div></>;
}
