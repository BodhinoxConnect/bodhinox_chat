'use client';

// P4 UI preview (System B): Leads › Tasks with sample data, shown while the real tasks
// (src/components/tasks/my-tasks, behind tasksOnLeadsEnabled) are switched off.
import { useTranslations } from 'next-intl';
import { PageHeader } from '@/components/ui/page-header';
import { TasksView } from '@/components/pipelines/preview/sales-preview';

export function TasksPreviewPage() {
  const t = useTranslations('P4Preview.sales.tasks');
  return (
    <div className="min-w-0 space-y-5">
      <PageHeader title={t('pageTitle')} subtitle={t('pageSubtitle')} className="mb-0" />
      <div className="max-w-3xl"><TasksView /></div>
    </div>
  );
}
