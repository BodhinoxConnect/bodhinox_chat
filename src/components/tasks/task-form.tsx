'use client';

/** New or edited task: title, note, due day, one reminder and who does it. What it is about never changes here. */
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';

import {
  apiRequest, dueAtFromDay, memberLabel, zonedStartIso, type ApiFailure, type MemberOption,
} from '@/components/appointments/shared';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { FormRow, FormRows } from '@/components/ui/form-rows';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/ui/option-select';
import { Textarea } from '@/components/ui/textarea';
import { useAreaAccess } from '@/hooks/use-area';
import { localParts, minutesOf } from '@/lib/appointments/time';
import type { TaskKind, TaskStatus } from '@/lib/appointments/types';
import { dueDay } from './grouping';
import { DatePicker, TimePicker } from '@/components/ui/date-picker';

/** A task of GET /api/tasks as the browser receives it. */
export interface LeadTaskDto {
  id: string;
  kind: TaskKind;
  title: string;
  note: string | null;
  status: TaskStatus;
  due_at: string | null;
  remind_at: string | null;
  assigned_to: string | null;
  created_by: string | null;
  contact_id: string | null;
  contact_name: string | null;
  deal_id: string | null;
  deal_title: string | null;
  conversation_id: string | null;
  appointment_id: string | null;
}

/** The message (in Tasks.errors) for a failed call. */
export function taskFailureKey(failure: ApiFailure): 'gone' | 'readOnly' | 'tooMany' | 'failed' {
  if (failure.status === 404) return 'gone';
  if (failure.status === 403) return 'readOnly';
  if (failure.status === 429) return 'tooMany';
  return 'failed';
}

/** What a new task is about; the server checks every link and that the member can see the chat. */
export interface TaskLink { contact_id?: string; deal_id?: string; conversation_id?: string; message_id?: string }

export function TaskForm({ task, link, members, timeZone, onClose, onSaved }: {
  /** The task to edit, or null for a new one. */
  task: LeadTaskDto | null;
  /** Sent with a new task only. */
  link?: TaskLink;
  members: MemberOption[];
  timeZone: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useTranslations('Tasks');
  const ui = useTranslations('UiKit');
  // A closing reminder is named after its deal: without the area Deals its title is a neutral one and stays as it is.
  const access = useAreaAccess();
  const titleFixed = task?.kind === 'deal_closing' && !access.isOpen('/pipelines');
  const reminder = task?.remind_at ? localParts(new Date(task.remind_at), timeZone) : null;
  const initialDue = task?.due_at ? dueDay(task.due_at, timeZone) : '';
  const [title, setTitle] = useState(task?.title ?? '');
  const [note, setNote] = useState(task?.note ?? '');
  const [due, setDue] = useState(initialDue);
  const [remindDay, setRemindDay] = useState(reminder?.date ?? '');
  const [remindTime, setRemindTime] = useState(reminder?.hhmm ?? '09:00');
  const [assignee, setAssignee] = useState(task?.assigned_to ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ReturnType<typeof taskFailureKey> | null>(null);

  async function save(event: FormEvent) {
    event.preventDefault();
    const remindAt = remindDay && remindTime ? zonedStartIso(remindDay, minutesOf(remindTime), timeZone) : null;
    if (remindDay && !remindAt) return setError('failed');
    // Only what changed: an untouched reminder keeps its exact time and is not sent again.
    const remindChanged = remindDay !== (reminder?.date ?? '') || (!!remindDay && remindTime !== reminder?.hhmm);
    const body = {
      ...(task ? {} : link),
      ...(!titleFixed && title.trim() !== task?.title ? { title: title.trim() } : {}),
      note: note.trim() || null,
      assigned_to: assignee || null,
      ...(due !== initialDue ? { due_at: dueAtFromDay(due) } : {}),
      ...(remindChanged ? { remind_at: remindAt } : {}),
    };
    setBusy(true);
    setError(null);
    const r = await apiRequest(task ? `/api/tasks/${task.id}` : '/api/tasks', { method: task ? 'PATCH' : 'POST', body });
    setBusy(false);
    if (!r.ok) return setError(taskFailureKey(r));
    onSaved();
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <form data-testid="task-form" className="space-y-4" onSubmit={(event) => void save(event)}>
          <DialogHeader>
            <DialogTitle>{task ? t('edit') : t('add')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="task-title">{t('form.title')}</Label>
            <Input id="task-title" autoFocus required maxLength={200} readOnly={titleFixed} aria-describedby={titleFixed ? 'task-title-hint' : undefined}
              value={title} onChange={(e) => setTitle(e.target.value)} />
            {titleFixed && <p id="task-title-hint" className="text-xs text-muted-foreground">{t('form.titleFromDeal')}</p>}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="task-note">{t('form.note')}</Label>
            <Textarea id="task-note" maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
          <FormRows>
            <FormRow label={t('form.due')} htmlFor="task-due">
              <DatePicker id="task-due" label={t('form.due')} value={due} onChange={(v) => setDue(v)} variant="field" />
            </FormRow>
            <FormRow label={t('form.remindDate')} htmlFor="task-remind-day">
              <DatePicker id="task-remind-day" label={t('form.remindDate')} value={remindDay} onChange={(v) => setRemindDay(v)} variant="field" />
            </FormRow>
            {remindDay && (
              <FormRow label={t('form.remindTime')} htmlFor="task-remind-time">
                <TimePicker id="task-remind-time" label={t('form.remindTime')} value={remindTime} onChange={(v) => setRemindTime(v)} />
              </FormRow>
            )}
            <FormRow label={t('form.assignee')} htmlFor="task-assignee">
              <OptionSelect id="task-assignee" aria-label={t('form.assignee')} className="w-48" value={assignee} onValueChange={setAssignee}
                options={[{ value: '', label: t('form.unassigned') }, ...members.map((m) => ({ value: m.user_id, label: memberLabel(m) }))]} />
            </FormRow>
          </FormRows>
          {error && <p role="alert" className="text-sm text-destructive">{t(`errors.${error}`)}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>{ui('cancel')}</Button>
            <Button type="submit" disabled={busy || !title.trim()}>{t('form.save')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
