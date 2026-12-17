'use client';

/** The chat header's open-task count (v1.3-i); nothing at zero. Key it by the chat. */
import { useState } from 'react';
import { ListChecks } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { LeadTaskList, type TaskEditing } from './lead-tasks';
import { TaskDialog } from './task-dialog';
import { leadTaskCount, useLeadTasks } from './use-lead-tasks';

export function ChatTasksChip({ conversationId, canWrite }: { conversationId: string; canWrite: boolean }) {
  const t = useTranslations('Tasks');
  const { tasks } = useLeadTasks({ conversationId });
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<TaskEditing>(null);
  const label = t('openCount', { count: tasks?.length ?? 0 });
  return (
    <>
      {!!tasks?.length && (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger aria-label={label} title={label} data-thread-tasks
            className="inline-flex h-9 shrink-0 items-center gap-1 rounded-full bg-muted px-2.5 text-[13px] font-semibold tabular-nums hover:bg-muted/70">
            <ListChecks className="size-4" aria-hidden />{leadTaskCount(tasks.length)}
          </PopoverTrigger>
          <PopoverContent align="end" className="max-h-96 w-80 overflow-y-auto">
            {/* The dialog replaces the popover: it must outlive it. */}
            <LeadTaskList tasks={tasks} canWrite={canWrite} onEdit={(task) => { setOpen(false); setEditing(task); }} />
          </PopoverContent>
        </Popover>
      )}
      {editing && (
        <TaskDialog task={editing === 'new' ? null : editing} link={{ conversation_id: conversationId }} onClose={() => setEditing(null)} />
      )}
    </>
  );
}
