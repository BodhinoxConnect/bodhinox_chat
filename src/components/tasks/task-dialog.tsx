'use client';

/** The task form for any screen (v1.3-i). Mounted only while open, so the members load on demand. */
import { useMembers } from '@/components/appointments/shared';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { TaskForm, type LeadTaskDto, type TaskLink } from './task-form';
import { announceTasksChanged } from './use-lead-tasks';

export function TaskDialog({ task, link, onClose, onSaved }: {
  task: LeadTaskDto | null;
  /** What a new task is about. */
  link: TaskLink;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const members = useMembers();
  const { timeZone } = useWorkspaceTime();
  return (
    <TaskForm task={task} link={link} members={members} timeZone={timeZone} onClose={onClose}
      onSaved={() => { announceTasksChanged(); onClose(); onSaved?.(); }} />
  );
}
