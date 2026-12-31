'use client';

/**
 * Tickets (/tickets, v2.2-e): customer tickets the member can see, open and pending first, with filters and private saved
 * views. ?ticket=<id> (an alert's notification) opens that ticket. A new ticket is still made from a chat only. The server
 * leaves out tickets on chats the member cannot see.
 */
import { useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { SlidersHorizontal, Ticket } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';

import { AreaLink } from '@/components/auth/area-link';
import { apiRequest, dueAtFromDay, formatDueDate, memberLabel, useMembers } from '@/components/appointments/shared';
import { dueDay } from '@/components/tasks/grouping';
import { Badge } from '@/components/ui/badge';
import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/ui/option-select';
import { PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { useAuth } from '@/hooks/use-auth';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { hasMinRole } from '@/lib/auth/roles';
import { MAX_TICKET_SEARCH, type TicketFilters } from '@/lib/customer-tickets/filters';
import { TICKET_PRIORITIES, TICKET_STATUSES, isTicketOverdue, type TicketDto, type TicketPriority, type TicketStatus } from '@/lib/customer-tickets/types';
import { cn } from '@/lib/utils';
import { TicketDialog, useTeams } from './ticket-dialog';
import { TicketSettingsDialog } from './ticket-settings-dialog';
import { TicketViewsMenu } from './ticket-views-menu';
import { useTicketList } from './use-ticket-list';

const SEARCH_DELAY_MS = 300;

export function TicketsPage() {
  const t = useTranslations('CustomerTickets');
  const locale = useLocale();
  const linkedId = useSearchParams().get('ticket');
  const { accountRole } = useAuth();
  const canWrite = !!accountRole && hasMinRole(accountRole, 'agent');
  const isAdmin = !!accountRole && hasMinRole(accountRole, 'admin');
  const { timeZone } = useWorkspaceTime();
  const members = useMembers();
  const teams = useTeams();
  const [filters, setFilters] = useState<TicketFilters>({});
  const [search, setSearch] = useState('');
  const { tickets, failed, reload, hasMore, loadMore, loadingMore, moreFailed } = useTicketList(filters);
  const [open, setOpen] = useState<TicketDto | undefined>(undefined);
  const [gone, setGone] = useState(false);
  const [settings, setSettings] = useState(false);

  const change = (next: Partial<TicketFilters>) => setFilters((now) => ({ ...now, ...next }));
  useEffect(() => {
    const timer = setTimeout(() => setFilters((now) => ((now.q ?? '') === search.trim() ? now : { ...now, q: search.trim() || undefined })), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (!linkedId) return;
    let live = true;
    void apiRequest<{ item: TicketDto }>(`/api/tickets/${encodeURIComponent(linkedId)}`).then((r) => {
      if (!live) return;
      setGone(!r.ok && r.status === 404);
      if (r.ok) setOpen(r.data.item);
    });
    return () => { live = false; };
  }, [linkedId]);

  const toggle = (status: TicketStatus) => {
    const now = filters.statuses ?? [];
    const next = now.includes(status) ? now.filter((one) => one !== status) : [...now, status];
    change({ statuses: next.length ? next : undefined });
  };
  const filtered = Object.values(filters).some((value) => value !== undefined);
  const assignee = (id: string | null) => {
    const member = id ? members.find((one) => one.user_id === id) : null;
    return member ? memberLabel(member) : id ? '?' : t('form.unassigned');
  };
  const pill = (on: boolean) => cn('h-8 rounded-full border px-3 text-[13px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:h-11',
    on ? 'border-transparent bg-primary/10 text-primary' : 'border-border hover:bg-muted');

  const row = (ticket: TicketDto) => (
    <li key={ticket.id} data-testid="ticket-row" className="flex flex-wrap items-center gap-x-3 gap-y-2 p-3">
      <button type="button" onClick={() => setOpen(ticket)}
        className="min-w-0 flex-1 basis-60 space-y-1 rounded-lg text-start outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50">
        <span className="block text-sm font-medium break-words"><bdi className="text-muted-foreground">#{ticket.number}</bdi> <Bdi>{ticket.subject}</Bdi></span>
      </button>
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <Badge variant={ticket.status === 'open' ? 'secondary' : 'outline'}>{t(`statuses.${ticket.status}`)}</Badge>
        {ticket.priority !== 'normal' && <Badge variant={ticket.priority === 'urgent' ? 'destructive' : 'outline'}>{t(`priorities.${ticket.priority}`)}</Badge>}
        {isTicketOverdue(ticket, new Date()) && <Badge variant="destructive">{t('page.overdue')}</Badge>}
        {ticket.due_at && <span>{formatDueDate(dueAtFromDay(dueDay(ticket.due_at, timeZone)) as string, locale)}</span>}
        <Bdi>{assignee(ticket.assigned_to)}</Bdi>
        {ticket.conversation_id && (
          <AreaLink hide href={`/inbox?c=${ticket.conversation_id}`} className="rounded-full bg-muted px-2 py-0.5 text-foreground hover:underline">{t('page.openChat')}</AreaLink>
        )}
      </span>
    </li>
  );

  return (
    <div data-testid="tickets-page" data-support-area="tickets.list" className="mx-auto w-full max-w-[1440px] min-w-0">
      <PageHeader title={t('title')}
        primaryAction={isAdmin && <Button type="button" variant="outline" onClick={() => setSettings(true)}><SlidersHorizontal className="size-4" aria-hidden />{t('settings.title')}</Button>}>
        <Input type="search" className="w-full sm:w-56" value={search} maxLength={MAX_TICKET_SEARCH} aria-label={t('page.search')} placeholder={t('page.search')}
          onChange={(event) => setSearch(event.target.value)} />
        <div role="group" aria-label={t('form.status')} className="flex flex-wrap gap-1.5">
          {TICKET_STATUSES.map((status) => (
            <button key={status} type="button" aria-pressed={filters.statuses?.includes(status) ?? false} className={pill(filters.statuses?.includes(status) ?? false)}
              onClick={() => toggle(status)}>{t(`statuses.${status}`)}</button>
          ))}
          <button type="button" aria-pressed={!!filters.overdue} className={pill(!!filters.overdue)}
            onClick={() => change({ overdue: filters.overdue ? undefined : true })}>{t('page.overdue')}</button>
        </div>
        <OptionSelect fit size="sm" aria-label={t('form.priority')} value={filters.priority ?? ''} onValueChange={(value) => change({ priority: (value || undefined) as TicketPriority | undefined })}
          options={[{ value: '', label: t('filters.anyPriority') }, ...TICKET_PRIORITIES.map((value) => ({ value, label: t(`priorities.${value}`) }))]} />
        <OptionSelect fit size="sm" aria-label={t('form.assignee')} value={filters.assignedTo ?? ''} onValueChange={(value) => change({ assignedTo: value || undefined })}
          options={[{ value: '', label: t('filters.anyone') }, { value: 'me', label: t('filters.me') }, { value: 'none', label: t('form.unassigned') },
            ...members.map((member) => ({ value: member.user_id, label: memberLabel(member) }))]} />
        {teams.length > 0 && (
          <OptionSelect fit size="sm" aria-label={t('form.team')} value={filters.teamId ?? ''} onValueChange={(value) => change({ teamId: value || undefined })}
            options={[{ value: '', label: t('filters.anyTeam') }, ...teams.map((team) => ({ value: team.id, label: team.name }))]} />
        )}
        <TicketViewsMenu current={filters} onApply={(next) => { setSearch(''); setFilters(next); }} />
        {filtered && <Button type="button" size="sm" variant="ghost" onClick={() => { setSearch(''); setFilters({}); }}>{t('filters.clear')}</Button>}
      </PageHeader>
      <div className="space-y-4">
        {gone && <p role="status" className="rounded-group border border-separator bg-grouped-surface p-3 text-sm text-muted-foreground">{t('errors.gone')}</p>}
        {failed ? <InlineError onRetry={() => void reload()} />
          : !tickets ? <PageLoading rows={4} />
            : tickets.length === 0 ? <EmptyState icon={Ticket} title={filtered ? t('page.emptyFiltered') : t('empty')} body={filtered ? undefined : t('page.empty')} />
              : <ul className="divide-y divide-separator rounded-group border border-separator bg-grouped-surface">{tickets.map(row)}</ul>}
        {moreFailed ? <InlineError className="py-2" onRetry={() => void loadMore()} /> : tickets && hasMore && (
          <div className="flex justify-center"><Button type="button" variant="outline" disabled={loadingMore} onClick={() => void loadMore()}>{t('page.loadMore')}</Button></div>
        )}
      </div>
      {open && <TicketDialog key={open.id} ticket={open} canWrite={canWrite} onClose={() => setOpen(undefined)} />}
      {settings && <TicketSettingsDialog onClose={() => setSettings(false)} />}
    </div>
  );
}
