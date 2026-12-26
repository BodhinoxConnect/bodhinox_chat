'use client';

/** Follow-up tasks (next steps after a no-show, rebooking reminders, manual tasks). */
import { ListChecks, Plus, X } from 'lucide-react';
import { EmptyState } from '@/components/ui/empty-state';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { OptionSelect } from '@/components/ui/option-select';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useLocale, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { FormRow, FormRows } from '@/components/ui/form-rows';
import { Input } from '@/components/ui/input';
import { MoreMenu } from '@/components/ui/page-header';
import { TaskCheck } from '@/components/tasks/task-check';
import { useAreaAccess } from '@/hooks/use-area';
import type { TaskKind, TaskStatus } from '@/lib/appointments/types';
import { TASK_STATUSES } from '@/lib/appointments/types';
import { apiRequest, dueAtFromDay, formatDueDate, memberLabel, useFailureText, useMembers } from './shared';
import { DatePicker } from '@/components/ui/date-picker';

export interface TaskDto {
  id: string; kind: TaskKind; title: string; due_at: string | null; assigned_to: string | null; status: TaskStatus;
  appointment_id: string | null;
  /** The AI call it was made in, when this member may open it. */
  voice_call_id?: string | null;
}

export function TasksPanel({ canManage, onOpenAppointment }: { canManage: boolean; onOpenAppointment: (id: string) => void }) {
  const t = useTranslations('Appointments');
  const tTasks = useTranslations('Tasks');
  const ui = useTranslations('UiKit');
  const tReview = useTranslations('NeedsReview');
  const { isOpen } = useAreaAccess();
  const locale = useLocale();
  const failureText = useFailureText();
  const members = useMembers();
  const [status, setStatus] = useState<TaskStatus>('open');
  const [tasks, setTasks] = useState<TaskDto[] | null>(null);
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');
  const [assignee, setAssignee] = useState('');
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    const r = await apiRequest<{ tasks: TaskDto[] }>(`/api/appointments/tasks?status=${status}`);
    setTasks(r.ok ? r.data.tasks ?? [] : []);
  }, [status]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  async function add() {
    setBusy(true);
    const r = await apiRequest('/api/appointments/tasks', {
      method: 'POST', body: { title: title.trim(), kind: 'manual', due_at: dueAtFromDay(due), assigned_to: assignee || null },
    });
    setBusy(false);
    if (!r.ok) return void toast.error(failureText(r));
    setTitle('');
    setDue('');
    setAdding(false);
    void load();
  }

  async function update(id: string, body: Record<string, unknown>) {
    const r = await apiRequest(`/api/appointments/tasks/${id}`, { method: 'PATCH', body });
    if (!r.ok) return void toast.error(failureText(r));
    void load();
  }

  const name = (id: string | null) => {
    const m = id ? members.find((x) => x.user_id === id) : null;
    return m ? memberLabel(m) : t('tasks.unassigned');
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="me-auto text-title-3 font-semibold">{t('tasks.title')}</h2>
        <SegmentedControl<TaskStatus> aria-label={t('schedule.filterStatus')} value={status} onValueChange={setStatus}
          options={TASK_STATUSES.map((s) => ({ value: s, label: t(`tasks.statuses.${s}`) }))} />
        {canManage && <Button type="button" variant="outline" onClick={() => setAdding(true)}><Plus className="size-4" aria-hidden />{t('tasks.add')}</Button>}
      </div>
      {tasks && tasks.length === 0 && <EmptyState icon={ListChecks} title={status === 'open' ? t('tasks.empty') : tTasks('empty')} />}
      {!!tasks?.length && <ul className="divide-y divide-separator rounded-group border border-separator bg-grouped-surface text-sm">
        {tasks.map((task) => (
          <li key={task.id} className="flex items-center gap-3 p-3">
            {/* Like Reminders, and like the Tasks page: the circle marks it done. */}
            {canManage && task.status === 'open' && (
              <TaskCheck label={t('tasks.markDone')} onClick={() => void update(task.id, { status: 'done' })} />
            )}
            <div className="min-w-0 flex-1">
              {task.appointment_id
                ? <button type="button" className="block max-w-full wrap-anywhere text-start font-medium hover:underline" onClick={() => onOpenAppointment(task.appointment_id as string)}>{task.title}</button>
                : <p className="wrap-anywhere font-medium">{task.title}</p>}
              <p className="text-xs text-muted-foreground">
                {[task.kind !== 'manual' && t(`tasks.kinds.${task.kind}`), task.due_at && formatDueDate(task.due_at, locale), name(task.assigned_to)].filter(Boolean).join(' · ')}
              </p>
              {task.voice_call_id && isOpen(`/inbox/calls/ai/${task.voice_call_id}`) && (
                <Link href={`/inbox/calls/ai/${task.voice_call_id}`} className="text-xs text-primary hover:underline">{tReview('openCall')}</Link>
              )}
            </div>
            {canManage && task.status === 'open' && (
              <MoreMenu actions={[{ label: t('tasks.cancel'), icon: X, destructive: true, onSelect: () => void update(task.id, { status: 'cancelled' }) }]} />
            )}
          </li>
        ))}
      </ul>}
      <Dialog open={adding} onOpenChange={(open) => { if (!busy) setAdding(open); }}>
        <DialogContent className="sm:max-w-md">
          <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void add(); }}>
            <DialogHeader><DialogTitle>{t('tasks.add')}</DialogTitle></DialogHeader>
            <Input autoFocus aria-label={t('tasks.titleLabel')} placeholder={t('tasks.titleLabel')} maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} />
            <FormRows>
              <FormRow label={t('tasks.due')}><DatePicker label={t('tasks.due')} value={due} onChange={setDue} variant="field" /></FormRow>
              <FormRow label={t('tasks.assignee')}>
                <OptionSelect aria-label={t('tasks.assignee')} className="w-48" value={assignee} onValueChange={setAssignee}
                  options={[{ value: '', label: t('tasks.unassigned') }, ...members.map((m) => ({ value: m.user_id, label: memberLabel(m) }))]} />
              </FormRow>
            </FormRows>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setAdding(false)}>{ui('cancel')}</Button>
              <Button type="submit" disabled={busy || !title.trim()}>{t('tasks.add')}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
