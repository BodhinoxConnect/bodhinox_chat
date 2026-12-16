import { notFound } from 'next/navigation';
import { Suspense } from 'react';

import { MyTasks } from '@/components/tasks/my-tasks';
import { tasksOnLeadsEnabled } from '@/lib/tasks/flag';

// The switch is read per request, so this page is never prerendered with the build's value.
export const dynamic = 'force-dynamic';

/** Sales › Tasks (v1.3-h): my tasks and everyone's, on deals, chats, contacts and appointments. */
export default function TasksPage() {
  if (!tasksOnLeadsEnabled()) notFound();
  return (
    <Suspense fallback={null}>
      <MyTasks />
    </Suspense>
  );
}
