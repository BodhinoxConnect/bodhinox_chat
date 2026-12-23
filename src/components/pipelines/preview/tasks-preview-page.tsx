'use client';

// P4 UI preview (System B): Leads › Tasks with sample data, shown while the real tasks
// (src/components/tasks/my-tasks, behind tasksOnLeadsEnabled) are switched off.
import { TasksView } from '@/components/pipelines/preview/sales-preview';

export function TasksPreviewPage() {
  return <TasksView />;
}
