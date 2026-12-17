import { Suspense } from 'react';

import { MyTasks } from '@/components/tasks/my-tasks';
import { TasksPreviewPage } from '@/components/pipelines/preview/tasks-preview-page';
import { tasksOnLeadsEnabled } from '@/lib/tasks/flag';

// The switch is read per request, so this page is never prerendered with the build's value.
export const dynamic = 'force-dynamic';

/** Leads › Tasks (v1.3-h): my tasks and everyone's, on leads, chats, contacts and appointments.
 *  With the switch off, the sample-data preview (marked Preview in the tab) shows instead. */
export default function TasksPage() {
  if (!tasksOnLeadsEnabled()) return <TasksPreviewPage />;
  return (
    <Suspense fallback={null}>
      <MyTasks />
    </Suspense>
  );
}
