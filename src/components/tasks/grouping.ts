/** Open tasks by when they are due, in the workspace's time zone (pure; tested). */
import { localDay } from '@/lib/appointments/time';

export const TASK_GROUPS = ['overdue', 'today', 'upcoming', 'noDate'] as const;
export type TaskGroup = (typeof TASK_GROUPS)[number];

/**
 * The calendar day a task is due. A picked day is stored as UTC midnight and is that day everywhere
 * (dueAtFromDay); a time the system set (a meeting to check) is the day it falls on in `tz`.
 */
export function dueDay(iso: string, tz: string): string {
  const at = new Date(iso);
  return at.getTime() % 86_400_000 === 0 ? at.toISOString().slice(0, 10) : localDay(at, tz);
}

export function groupTasks<T extends { due_at: string | null }>(tasks: readonly T[], now: Date, tz: string): { group: TaskGroup; tasks: T[] }[] {
  const today = localDay(now, tz);
  const groupOf = (task: T): TaskGroup => {
    if (!task.due_at) return 'noDate';
    const day = dueDay(task.due_at, tz);
    return day < today ? 'overdue' : day === today ? 'today' : 'upcoming';
  };
  return TASK_GROUPS.map((group) => ({ group, tasks: tasks.filter((task) => groupOf(task) === group) })).filter((g) => g.tasks.length > 0);
}
