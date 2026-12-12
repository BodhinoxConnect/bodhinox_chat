'use client';

// P4 UI preview (System B): Sales › Tasks, the follow-up tasks on contacts, leads and chats.
// Sample data until System A adds the tasks table and routes (see sales-preview.tsx).
import { useTranslations } from 'next-intl';
import { PageHeader } from '@/components/ui/page-header';
import { TasksView } from '@/components/pipelines/preview/sales-preview';

export default function TasksPage() {
  const t = useTranslations('P4Preview.sales.tasks');
  return (
    <div className="min-w-0 space-y-5">
      <PageHeader title={t('pageTitle')} subtitle={t('pageSubtitle')} className="mb-0" />
      <div className="max-w-3xl"><TasksView /></div>
    </div>
  );
}
