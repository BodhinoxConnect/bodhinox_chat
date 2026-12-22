'use client';

/**
 * A new or existing customer ticket (v2.2-d). Mounted only while open, so members, teams and the history load on demand.
 * An existing ticket also shows its status and history; a closed one, or one a viewer opens, is read only. The number and
 * what the ticket is about never change here.
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'next-intl';

import { apiRequest, dueAtFromDay, formatDueDate, memberLabel, useMembers } from '@/components/appointments/shared';
import { dueDay } from '@/components/tasks/grouping';
import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/ui/option-select';
import { Textarea } from '@/components/ui/textarea';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import {
  MAX_TICKET_DESCRIPTION, MAX_TICKET_SUBJECT, TICKET_PRIORITIES, TICKET_STATUSES,
  type TicketDto, type TicketEventDto, type TicketPriority, type TicketStatus,
} from '@/lib/customer-tickets/types';
import { announceTicketsChanged, ticketFailureKey } from './use-tickets';

/** What a new ticket is about; the server checks it and that the member can see the chat. */
export type TicketLink = { conversation_id: string } | { message_id: string };

interface TeamOption { id: string; name: string }

function useTeams(): TeamOption[] {
  const [teams, setTeams] = useState<TeamOption[]>([]);
  useEffect(() => {
    let live = true;
    void apiRequest<{ teams?: TeamOption[] }>('/api/teams').then((r) => { if (live && r.ok) setTeams(r.data.teams ?? []); });
    return () => { live = false; };
  }, []);
  return teams;
}

/** One line of the history. `name` gives a member's or team's current name, or null once it is gone. */
export function TicketHistoryLine({ event, name }: { event: TicketEventDto; name: (kind: 'assignee' | 'team', id: string) => string | null }) {
  const t = useTranslations('CustomerTickets');
  const locale = useLocale();
  const { timeZone, formatDate } = useWorkspaceTime();
  const word = (value: string | null): string => {
    if (!value) return t('history.none');
    if (event.kind === 'status') return t(`statuses.${value as TicketStatus}`);
    if (event.kind === 'priority') return t(`priorities.${value as TicketPriority}`);
    if (event.kind === 'due') return formatDueDate(dueAtFromDay(dueDay(value, timeZone)) as string, locale);
    return (event.kind === 'assignee' || event.kind === 'team' ? name(event.kind, value) : null) ?? '?';
  };
  const actor = event.actor_id ? name('assignee', event.actor_id) : null;
  return (
    <li data-testid="ticket-event" className="text-xs">
      <p><Bdi className="break-words">{t(`history.${event.kind}`, { from: word(event.from_value), to: word(event.to_value) })}</Bdi></p>
      <p className="text-[11px] text-muted-foreground">{actor && <><Bdi>{actor}</Bdi>, </>}{formatDate(event.created_at)}</p>
    </li>
  );
}

export function TicketDialog({ ticket, link, canWrite = true, onClose, onSaved }: {
  /** The ticket to open, or null for a new one. */
  ticket: TicketDto | null;
  /** Sent with a new ticket only. */
  link?: TicketLink;
  canWrite?: boolean;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const t = useTranslations('CustomerTickets');
  const { timeZone } = useWorkspaceTime();
  const members = useMembers();
  const teams = useTeams();
  const readOnly = !canWrite || ticket?.status === 'closed';
  const initial = {
    subject: ticket?.subject ?? '', description: ticket?.description ?? '', priority: ticket?.priority ?? 'normal', status: ticket?.status ?? 'open',
    due: ticket?.due_at ? dueDay(ticket.due_at, timeZone) : '', assignee: ticket?.assigned_to ?? '', team: ticket?.team_id ?? '',
  };
  const [form, setForm] = useState(initial);
  const set = (change: Partial<typeof initial>) => setForm((current) => ({ ...current, ...change }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ReturnType<typeof ticketFailureKey> | null>(null);

  const ticketId = ticket?.id;
  const [events, setEvents] = useState<TicketEventDto[] | null>(null);
  const [historyFailed, setHistoryFailed] = useState(false);
  const loadHistory = useCallback(async () => {
    if (!ticketId) return;
    const r = await apiRequest<{ events?: TicketEventDto[] }>(`/api/tickets/${ticketId}`);
    setHistoryFailed(!r.ok);
    setEvents(r.ok ? r.data.events ?? [] : null);
  }, [ticketId]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadHistory();
  }, [loadHistory]);
  const name = (kind: 'assignee' | 'team', id: string) => {
    if (kind === 'team') return teams.find((team) => team.id === id)?.name ?? null;
    const member = members.find((m) => m.user_id === id);
    return member ? memberLabel(member) : null;
  };

  async function save(event: FormEvent) {
    event.preventDefault();
    if (readOnly) return;
    // An edit sends only what changed here, so it never undoes a colleague's change to another field.
    const is = (key: keyof typeof initial) => !ticket || form[key] !== initial[key];
    const body = {
      ...(ticket ? {} : link),
      ...(is('subject') ? { subject: form.subject.trim() } : {}),
      ...(is('description') ? { description: form.description.trim() || null } : {}),
      ...(is('priority') ? { priority: form.priority } : {}),
      ...(is('due') ? { due_at: dueAtFromDay(form.due) } : {}),
      ...(is('assignee') ? { assigned_to: form.assignee || null } : {}),
      ...(is('team') ? { team_id: form.team || null } : {}),
      ...(ticket && is('status') ? { status: form.status } : {}),
    };
    if (ticket && !Object.keys(body).length) return onClose();
    setBusy(true);
    setError(null);
    const r = await apiRequest(ticket ? `/api/tickets/${ticket.id}` : '/api/tickets', { method: ticket ? 'PATCH' : 'POST', body });
    setBusy(false);
    // Also after a refusal: the ticket may be gone, or closed by someone else.
    if (r.ok || r.status === 404 || r.status === 409) announceTicketsChanged();
    if (!r.ok) return setError(ticketFailureKey(r));
    onClose();
    onSaved?.();
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent>
        <form data-testid="ticket-form" className="space-y-4" onSubmit={(event) => void save(event)}>
          <DialogHeader>
            <DialogTitle>{ticket ? t('edit', { number: String(ticket.number) }) : t('add')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="ticket-subject">{t('form.subject')}</Label>
            <Input id="ticket-subject" autoFocus={!ticket} required maxLength={MAX_TICKET_SUBJECT} readOnly={readOnly} value={form.subject}
              onChange={(e) => set({ subject: e.target.value })} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ticket-description">{t('form.description')}</Label>
            <Textarea id="ticket-description" maxLength={MAX_TICKET_DESCRIPTION} readOnly={readOnly} value={form.description}
              onChange={(e) => set({ description: e.target.value })} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            {ticket && (
              <div className="space-y-1.5">
                <Label htmlFor="ticket-status">{t('form.status')}</Label>
                <OptionSelect id="ticket-status" aria-label={t('form.status')} disabled={readOnly} value={form.status}
                  onValueChange={(value) => set({ status: value as TicketStatus })}
                  options={TICKET_STATUSES.map((value) => ({ value, label: t(`statuses.${value}`) }))} />
              </div>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="ticket-priority">{t('form.priority')}</Label>
              <OptionSelect id="ticket-priority" aria-label={t('form.priority')} disabled={readOnly} value={form.priority}
                onValueChange={(value) => set({ priority: value as TicketPriority })}
                options={TICKET_PRIORITIES.map((value) => ({ value, label: t(`priorities.${value}`) }))} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ticket-due">{t('form.due')}</Label>
              <Input id="ticket-due" type="date" readOnly={readOnly} value={form.due} onChange={(e) => set({ due: e.target.value })} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ticket-assignee">{t('form.assignee')}</Label>
              <OptionSelect id="ticket-assignee" aria-label={t('form.assignee')} disabled={readOnly} value={form.assignee}
                onValueChange={(assignee) => set({ assignee })}
                options={[{ value: '', label: t('form.unassigned') }, ...members.map((m) => ({ value: m.user_id, label: memberLabel(m) }))]} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ticket-team">{t('form.team')}</Label>
              <OptionSelect id="ticket-team" aria-label={t('form.team')} disabled={readOnly} value={form.team} onValueChange={(team) => set({ team })}
                options={[{ value: '', label: t('form.noTeam') }, ...teams.map((team) => ({ value: team.id, label: team.name }))]} />
            </div>
          </div>
          {form.status === 'closed' && <p className="text-xs text-muted-foreground">{t('closedNote')}</p>}
          {ticket && (
            <section aria-labelledby="ticket-history" className="space-y-2">
              <h3 id="ticket-history" className="text-sm font-medium">{t('history.title')}</h3>
              {historyFailed ? <InlineError className="py-2" onRetry={() => void loadHistory()} />
                : events ? (
                  <ul className="max-h-48 space-y-2 overflow-y-auto">
                    {events.map((event) => <TicketHistoryLine key={event.id} event={event} name={name} />)}
                  </ul>
                ) : <div aria-hidden className="h-9 animate-pulse rounded-lg bg-muted" />}
            </section>
          )}
          {error && <p role="alert" className="text-sm text-destructive">{t(`errors.${error}`)}</p>}
          {!readOnly && (
            <DialogFooter>
              <Button type="submit" disabled={busy || !form.subject.trim()}>{t('form.save')}</Button>
            </DialogFooter>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
