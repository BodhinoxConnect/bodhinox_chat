'use client';

/**
 * My tasks (/tasks, v1.3-h): tasks on deals, chats, contacts and appointments. Mine or everyone's; open ones grouped by
 * when they are due in workspace time. ?task=<id> (a reminder's notification) opens the list the task is in and marks
 * it. A task of an appointment changes through the appointment route, which checks appointments.manage. The server leaves
 * out tasks on chats the member cannot see.
 */
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, ListChecks, Pencil, Plus, X } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { apiRequest, dueAtFromDay, formatDueDate, memberLabel, useMembers } from '@/components/appointments/shared';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { MoreMenu, PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useAreaAccess } from '@/hooks/use-area';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { useFeature } from '@/hooks/use-feature';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { TASK_STATUSES, type TaskStatus } from '@/lib/appointments/types';
import { hasMinRole } from '@/lib/auth/roles';
import { cn } from '@/lib/utils';
import { safeName } from '@/lib/ui/bidi';
import { dueDay, groupTasks } from './grouping';
import { TaskCheck } from './task-check';
import { TaskForm, taskFailureKey, type LeadTaskDto } from './task-form';

const SCOPES = ['mine', 'all'] as const;
type Scope = (typeof SCOPES)[number];

export function MyTasks() {
  const t = useTranslations('Tasks');
  const locale = useLocale();
  const linkedId = useSearchParams().get('task');
  const { user, accountRole } = useAuth();
  const seesDeals = useAreaAccess().isOpen('/pipelines');
  const canWrite = !!accountRole && hasMinRole(accountRole, 'agent');
  // A task of an appointment changes through the appointment route: a custom role needs its level there too.
  const canBook = useCan('send-messages', 'appointments');
  const mayBook = useFeature('appointments.manage') && canBook;
  const { isOpen } = useAreaAccess();
  const { timeZone, formatDate } = useWorkspaceTime();
  const members = useMembers();
  const [scope, setScope] = useState<Scope>('mine');
  const [status, setStatus] = useState<TaskStatus>('open');
  const [tasks, setTasks] = useState<LeadTaskDto[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [gone, setGone] = useState(false);
  const [editing, setEditing] = useState<LeadTaskDto | 'new' | null>(null);
  const request = useRef(0);
  const userId = user?.id;

  const load = useCallback(async () => {
    const turn = ++request.current;
    const r = await apiRequest<{ tasks: LeadTaskDto[] }>(`/api/tasks?scope=${scope}&status=${status}&limit=200`);
    // An older answer never replaces the list of the filters chosen since.
    if (turn !== request.current) return;
    setFailed(!r.ok);
    setTasks(r.ok ? r.data.tasks ?? [] : null);
  }, [scope, status]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  // A linked task may be done, or someone else's: show the list it is in.
  useEffect(() => {
    if (!linkedId || !userId) return;
    let live = true;
    void apiRequest<{ tasks: LeadTaskDto[] }>(`/api/tasks?scope=all&id=${encodeURIComponent(linkedId)}`).then((r) => {
      if (!live || !r.ok) return;
      const task = r.data.tasks?.[0];
      setGone(!task);
      if (!task) return;
      setStatus(task.status);
      setScope((task.assigned_to ?? task.created_by) === userId ? 'mine' : 'all');
    });
    return () => { live = false; };
  }, [linkedId, userId]);

  async function changeStatus(task: LeadTaskDto, next: TaskStatus) {
    const r = await apiRequest(`${task.appointment_id ? '/api/appointments/tasks' : '/api/tasks'}/${task.id}`,
      { method: 'PATCH', body: { status: next } });
    if (!r.ok) toast.error(t(`errors.${taskFailureKey(r)}`));
    void load();
  }

  const assignee = (id: string | null) => {
    const member = id ? members.find((m) => m.user_id === id) : null;
    return member ? memberLabel(member) : t('form.unassigned');
  };

  const row = (task: LeadTaskDto) => {
    const links = [
      task.conversation_id && { href: `/inbox?c=${task.conversation_id}`, label: t('links.chat') },
      seesDeals && task.deal_id && { href: `/pipelines?deal=${task.deal_id}`, label: task.deal_title ?? t('links.deal') },
      task.contact_id && { href: `/contacts?contact=${task.contact_id}`, label: safeName(task.contact_name) || t('links.contact') },
      task.appointment_id && { href: `/appointments?id=${task.appointment_id}`, label: t('links.appointment') },
    ].filter((link) => !!link).filter((link) => isOpen(link.href));
    const canChange = canWrite && (!task.appointment_id || mayBook);
    const linked = task.id === linkedId;
    return (
      <li key={task.id} data-testid="task-row" aria-current={linked || undefined}
        ref={linked ? (node) => node?.scrollIntoView?.({ block: 'nearest' }) : undefined}
        className={cn('flex items-start gap-3 p-3 max-sm:px-4', linked && 'bg-primary/10')}>
        {/* Like Reminders: the circle marks it done. */}
        {canChange && task.status !== 'cancelled' && (
          <TaskCheck label={t(task.status === 'open' ? 'markDone' : 'reopen')} done={task.status !== 'open'}
            onClick={() => void changeStatus(task, task.status === 'open' ? 'done' : 'open')} />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm font-medium break-words">
            {task.title}
          </p>
          {task.note && <p className="line-clamp-2 text-sm break-words whitespace-pre-line text-muted-foreground">{task.note}</p>}
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            {task.kind !== 'manual' && <span>{t(`kinds.${task.kind}`)}</span>}
            {task.due_at && <span>{formatDueDate(dueAtFromDay(dueDay(task.due_at, timeZone)) as string, locale)}</span>}
            {task.remind_at && (
              <span className="inline-flex items-center gap-1">
                <Bell className="size-3" aria-hidden /><span className="sr-only">{t('reminder')}</span>{formatDate(task.remind_at, 'datetime')}
              </span>
            )}
            <span>{assignee(task.assigned_to)}</span>
            {links.map((link) => (
              <Link key={link.href} href={link.href} className="max-w-48 truncate rounded-full bg-muted px-2 py-0.5 text-foreground hover:underline">{link.label}</Link>
            ))}
          </p>
        </div>
        {canChange && (
          <div className="-my-1 shrink-0">
            {task.status === 'open' ? (
              <MoreMenu actions={[
                ...(task.appointment_id ? [] : [{ label: t('edit'), icon: Pencil, onSelect: () => setEditing(task) }]),
                { label: t('cancel'), icon: X, destructive: true, onSelect: () => void changeStatus(task, 'cancelled') },
              ]} />
            ) : task.status === 'cancelled' && <Button type="button" size="sm" variant="ghost" onClick={() => void changeStatus(task, 'open')}>{t('reopen')}</Button>}
          </div>
        )}
      </li>
    );
  };

  const list = (rows: LeadTaskDto[]) => (
    <ul className="divide-y divide-separator rounded-group border border-separator bg-grouped-surface">{rows.map(row)}</ul>
  );

  return (
    <div data-testid="my-tasks" data-support-area="tasks" className="mx-auto w-full max-w-[1440px] min-w-0">
      <PageHeader titleInBar title={t('title')}
        primaryAction={canWrite && <Button type="button" onClick={() => setEditing('new')}><Plus className="size-4" aria-hidden />{t('add')}</Button>}>
        <SegmentedControl<Scope> aria-label={t('scope.label')} value={scope} onValueChange={setScope}
          options={SCOPES.map((value) => ({ value, label: t(`scope.${value}`) }))} />
        <SegmentedControl<TaskStatus> aria-label={t('statuses.label')} value={status} onValueChange={setStatus}
          options={TASK_STATUSES.map((value) => ({ value, label: t(`statuses.${value}`) }))} />
      </PageHeader>
      <div className="space-y-6">
        {gone && <p role="status" className="rounded-group border border-separator bg-grouped-surface p-3 text-sm text-muted-foreground">{t('errors.gone')}</p>}
        {failed ? <InlineError onRetry={() => void load()} />
          : !tasks ? <PageLoading rows={4} />
            : tasks.length === 0 ? <EmptyState icon={ListChecks} title={t('empty')} />
              : status !== 'open' ? list(tasks)
                : groupTasks(tasks, new Date(), timeZone).map(({ group, tasks: rows }) => (
                  <section key={group} aria-label={t(`groups.${group}`)} className="space-y-2">
                    <h2 className={cn('text-title-3 font-semibold', group === 'overdue' && 'text-destructive')}>{t(`groups.${group}`)}</h2>
                    {list(rows)}
                  </section>
                ))}
      </div>
      {editing && (
        <TaskForm task={editing === 'new' ? null : editing} members={members} timeZone={timeZone} onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); void load(); }} />
      )}
    </div>
  );
}
