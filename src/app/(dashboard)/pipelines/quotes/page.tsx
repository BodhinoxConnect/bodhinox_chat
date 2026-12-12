'use client';

// P4 UI preview (System B): Sales › Pipelines › Quotes, GST quotes sent as a PDF with a payment link.
import { useTranslations } from 'next-intl';
import { PageHeader } from '@/components/ui/page-header';
import { QuotesView } from '@/components/pipelines/preview/sales-preview';

export default function QuotesPage() {
  const t = useTranslations('P4Preview.sales.quotes');
  return (
    <div className="min-w-0 space-y-5">
      <PageHeader title={t('pageTitle')} className="mb-0" />
      <div className="max-w-4xl"><QuotesView /></div>
    </div>
  );
}
