'use client';

/**
 * The Tickets section of the contact panel (v2.2-d): the contact's tickets, open and pending first. A row opens the ticket;
 * a new one is about the open chat. The server leaves out tickets on chats the member cannot see.
 */
import { useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';

import { dueAtFromDay, formatDueDate } from '@/components/appointments/shared';
import { dueDay } from '@/components/tasks/grouping';
import { Badge } from '@/components/ui/badge';
import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import type { TicketDto } from '@/lib/customer-tickets/types';
import { cn } from '@/lib/utils';
import { TicketDialog } from './ticket-dialog';
import { useTickets } from './use-tickets';

export function ContactTickets({ contactId, conversationId, canWrite, onCount }: {
  contactId: string;
  /** The open chat, which a new ticket is about; null when no chat is open. */
  conversationId: string | null;
  canWrite: boolean;
  /** How many listed tickets are open or pending; null while that is not known. Must be stable (a state setter). */
  onCount?: (count: number | null) => void;
}) {
  const t = useTranslations('CustomerTickets');
  const locale = useLocale();
  const { timeZone } = useWorkspaceTime();
  const { tickets, failed, reload } = useTickets(contactId);
  const [editing, setEditing] = useState<TicketDto | 'new' | null>(null);
  const count = tickets?.filter((ticket) => ticket.status === 'open' || ticket.status === 'pending').length ?? null;
  useEffect(() => { onCount?.(count); }, [count, onCount]);

  if (failed) return <InlineError className="py-4" onRetry={() => void reload()} />;
  if (!tickets) return <div aria-hidden className="h-9 animate-pulse rounded-lg bg-muted" />;
  return (
    <div className="space-y-2" data-testid="contact-tickets">
      {tickets.length === 0 ? <p className="text-xs text-muted-foreground">{t('empty')}</p> : (
        <ul className="space-y-1.5">
          {tickets.map((ticket) => (
            <li key={ticket.id} data-testid="contact-ticket">
              <button type="button" onClick={() => setEditing(ticket)}
                className={cn('w-full space-y-1 rounded-xl bg-muted/60 px-3 py-2 text-start outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50',
                  ticket.status === 'closed' && 'text-muted-foreground')}>
                <span className="block text-[13px] font-medium"><bdi>#{ticket.number}</bdi> <Bdi className="break-words">{ticket.subject}</Bdi></span>
                <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                  <Badge variant={ticket.status === 'open' ? 'secondary' : 'outline'}>{t(`statuses.${ticket.status}`)}</Badge>
                  {ticket.priority !== 'normal' && (
                    <Badge variant={ticket.priority === 'urgent' ? 'destructive' : 'outline'}>{t(`priorities.${ticket.priority}`)}</Badge>
                  )}
                  {ticket.due_at && <span>{formatDueDate(dueAtFromDay(dueDay(ticket.due_at, timeZone)) as string, locale)}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {canWrite && conversationId && (
        <Button type="button" size="sm" variant="outline" onClick={() => setEditing('new')}>
          <Plus className="size-3.5" aria-hidden />{t('add')}
        </Button>
      )}
      {editing && (
        <TicketDialog ticket={editing === 'new' ? null : editing} link={conversationId ? { conversation_id: conversationId } : undefined}
          canWrite={canWrite} onClose={() => setEditing(null)} />
      )}
    </div>
  );
}
