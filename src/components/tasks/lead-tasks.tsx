'use client';

/**
 * Open tasks on a lead (v1.3-i): the contact panel and the deal panel show LeadTasks; the chat header's chip shows
 * LeadTaskList in a popover. The server leaves out tasks on chats the member cannot see. An appointment's task changes
 * through the appointment route and is edited on Appointments.
 */
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { apiRequest, dueAtFromDay, formatDueDate } from '@/components/appointments/shared';
import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { hasFeature } from '@/lib/auth/member-access';
import { dueDay } from './grouping';
import { TaskCheck } from './task-check';
import { TaskDialog } from './task-dialog';
import { taskFailureKey, type LeadTaskDto, type TaskLink } from './task-form';
import { announceTasksChanged, useLeadTasks, type LeadTaskFilter } from './use-lead-tasks';

/** What the open dialog edits: a task, or 'new'. */
export type TaskEditing = LeadTaskDto | 'new' | null;

export function LeadTaskList({ tasks, canWrite, onEdit }: {
  tasks: LeadTaskDto[];
  canWrite: boolean;
  onEdit: (task: LeadTaskDto | 'new') => void;
}) {
  const t = useTranslations('Tasks');
  const locale = useLocale();
  const { timeZone } = useWorkspaceTime();
  // A task of an appointment changes through the appointment route: a custom role needs its level there too.
  const { access } = useAuth();
  const canBook = useCan('send-messages', 'appointments');
  const mayBook = !access || (canBook && hasFeature({ access }, 'appointments.manage'));

  async function markDone(task: LeadTaskDto) {
    const r = await apiRequest(`${task.appointment_id ? '/api/appointments/tasks' : '/api/tasks'}/${task.id}`,
      { method: 'PATCH', body: { status: 'done' } });
    if (!r.ok) toast.error(t(`errors.${taskFailureKey(r)}`));
    // Also after a refusal: the task may be gone or changed by someone else.
    announceTasksChanged();
  }

  return (
    <div className="space-y-2" data-testid="lead-tasks">
      {tasks.length === 0 ? <p className="text-xs text-muted-foreground">{t('emptyHere')}</p> : (
        <ul className="space-y-1.5">
          {tasks.map((task) => {
            const title = <Bdi className="break-words">{task.title}</Bdi>;
            return (
              <li key={task.id} data-testid="lead-task" className="flex items-start gap-2.5 rounded-xl bg-muted/60 px-3 py-2">
                {canWrite && (!task.appointment_id || mayBook) && <TaskCheck label={t('markDone')} onClick={() => void markDone(task)} />}
                <div className="min-w-0 flex-1 space-y-0.5">
                  {task.kind !== 'manual' && <p className="text-[11px] text-muted-foreground">{t(`kinds.${task.kind}`)}</p>}
                  {canWrite && !task.appointment_id
                    ? <button type="button" title={t('edit')} onClick={() => onEdit(task)} className="text-start text-[13px] font-medium hover:underline">{title}</button>
                    : <p className="text-[13px] font-medium">{title}</p>}
                  {task.due_at && <p className="text-[11px] text-muted-foreground">{formatDueDate(dueAtFromDay(dueDay(task.due_at, timeZone)) as string, locale)}</p>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {canWrite && (
          <Button type="button" size="sm" variant="outline" onClick={() => onEdit('new')}>
            <Plus className="size-3.5" aria-hidden />{t('addHere')}
          </Button>
        )}
        <Link href="/tasks" className="px-1 text-xs text-muted-foreground hover:underline">{t('viewAll')}</Link>
      </div>
    </div>
  );
}

/** The list with its own loading and dialog. Key it by the contact or deal it is about. */
export function LeadTasks({ filter, link, canWrite, onCount }: {
  filter: LeadTaskFilter;
  link: TaskLink;
  canWrite: boolean;
  /** How many open tasks are listed; null while that is not known. Must be stable (a state setter, useCallback). */
  onCount?: (count: number | null) => void;
}) {
  const { tasks, failed, reload } = useLeadTasks(filter);
  const [editing, setEditing] = useState<TaskEditing>(null);
  const count = tasks?.length ?? null;
  useEffect(() => { onCount?.(count); }, [count, onCount]);
  return (
    <>
      {failed ? <InlineError className="py-4" onRetry={() => void reload()} />
        : tasks ? <LeadTaskList tasks={tasks} canWrite={canWrite} onEdit={setEditing} />
          : <div aria-hidden className="h-9 animate-pulse rounded-lg bg-muted" />}
      {editing && <TaskDialog task={editing === 'new' ? null : editing} link={link} onClose={() => setEditing(null)} />}
    </>
  );
}
