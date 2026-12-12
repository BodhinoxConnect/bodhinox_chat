'use client';

// P4 UI preview (System B): Instagram › Growth tools: web forms from a DM, digital product delivery,
// webinars and events, and email tools. Opened from the Instagram Home preview card; not in the nav yet.
// System A adds it to InstagramTool/routes/sections and wires each card
// (see src/components/instagram/preview/growth-tools-preview.tsx).

import { useTranslations } from 'next-intl';

import { GrowthToolsPreview } from '@/components/instagram/preview/growth-tools-preview';
import { PageHeader } from '@/components/ui/page-header';

export default function InstagramGrowthToolsPreviewPage() {
  const t = useTranslations('P4Preview.instagram');
  return (
    <div>
      <PageHeader title={t('growth.title')} subtitle={t('growth.description')} />
      <GrowthToolsPreview />
    </div>
  );
}
